/**
 * POO-486 U2 — the Feishu connector driver (Electron main only).
 *
 * Everything Feishu rides the BUNDLED lark-cli binary (resources/bin/<platformKey>/lark-cli,
 * downloaded by scripts/build/common.ts downloadLarkCli). The CLI is spawned with an
 * INSTANCE-ISOLATED environment: HOME and XDG_CONFIG_HOME point into
 * `~/.polo-ai/connectors/feishu-home/<instanceKey>/`, so a Polo connection can never
 * read or overwrite a user-installed CLI's login (and two spaces never share tokens).
 *
 * Connect flow (spec §5.1/§5.2, POO-577 U4-E):
 *   1. `config init --new` runs in the background; the verification URL is lifted
 *      off its stdout and handed to the caller (the system browser opens it).
 *   2. `auth status --json` is polled every 2.5s until it reports authorized —
 *      the browser window closing does NOT affect the polling.
 *   3. Outcomes are enumerated: 'connected' | 'cancelled' (user) | 'failed'
 *      (cli_exit / cli_error / spawn_failed / messaging_unavailable). There is
 *      NO session deadline: the wait lives as long as the auth window is open;
 *      system steps classify per the 错误分类表 (immediate fail / unlimited
 *      backoff retry / 5-consecutive cap) and a lapsed official flow re-issues
 *      its login page automatically. Cancellation ends with the CLI child
 *      killed and the instance back to「未连接」— the handler owns the row/push
 *      updates and the diag analytics (start/finish/duration).
 *
 * The CLI subprocess is the ONLY state carrier: there is no daemon to leak.
 * Every entry point kills its child on exit, and disconnect removes the whole
 * instance config directory (scorched earth — tokens live only there).
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { CONFIG_DIR } from '@polo-ai/shared/config/paths'
import { connectorInstanceKey, type ConnectorFailureDetail } from '@polo-ai/shared/connectors'
import {
  LarkCliHomeError,
  disposeLarkCliHome,
  ensureLarkCliHome,
  resolveLarkCliHome,
  type LarkCliHomePlan,
} from './lark-cli-home'
import {
  FeishuMessageConsumer,
  NETWORK_EXIT_TAIL_RE,
  classifyPreflight,
  parseEnvelopeLoose,
  parseEventStatusConsumers,
  probeChannelAuthorization,
  type FeishuChannelContext,
  type FeishuInboundEvent,
  type PreflightVerdict,
} from './feishu-message-channel'

/** One-shot CLI invocations (auth status / docs search / fetch) get this long. */
const CLI_RUN_TIMEOUT_MS = 60_000
/** Spec §5.2: poll authorization status every 2–3 seconds. */
export const AUTH_POLL_INTERVAL_MS = 2_500
/**
 * POO-577 U4-E: the 45-minute hard deadline is GONE — the connect waits as
 * long as the auth window is open (the only exit is the user's cancel, the
 * close-guard verdict, or a classified permanent failure). What remains of
 * the old deadline discipline is the ERROR CLASSIFICATION backoff:
 */
/** System-step retry backoff: 1s after the first failure, doubling, 30s cap. */
export const CONNECT_RETRY_BACKOFF_INITIAL_MS = 1_000
export const CONNECT_RETRY_BACKOFF_MAX_MS = 30_000
/**
 * Unclassifiable / resource-starved step failures fail the connect after
 * this many CONSECUTIVE rounds (错误分类表: 本机资源临时不足 / 无法判定).
 */
export const CONNECT_STEP_MAX_CONSECUTIVE_FAILURES = 5
/**
 * POO-576 U3 (FROOT-07): the readiness wait declares the tool BROKEN after
 * this many CONSECUTIVE rounds whose exit was non-revoked and non-network —
 * a crash-looping binary never reaches readiness by retrying.
 */
const CONSECUTIVE_NOT_READY_EXIT_ROUNDS = 8
// The network exit signature (NETWORK_EXIT_TAIL_RE) is imported from
// feishu-message-channel — ONE shared constant: it feeds the consecutive-
// not-ready counter's reset here AND wins the exit classifier's first check.

/** Every way a connect attempt can end without 'connected'. */
export type FeishuConnectFailureReason =
  | 'user_cancelled'
  | 'timeout'
  | 'cli_exit'
  | 'cli_error'
  | 'spawn_failed'
  /**
   * POO-513 U5: the identity half succeeded but the MESSAGING half never
   * came up (dry-run preflight failed for non-permission reasons, the
   * 补开页 re-check never flipped green within the deadline, or the event
   * consumer could not reach readiness). The instance home burns like any
   * other failure — a half-connected channel must not linger.
   */
  | 'messaging_unavailable'

export type FeishuConnectOutcome =
  | {
      outcome: 'connected'
      durationMs: number
      /**
       * POO-513 U5: the connecting user's platform identity (open_id/user_id
       * from `auth status --json` identities.user). Absent when the envelope
       * didn't carry them (parser is tolerant; U6/U7 backfill later). The
       * driver's OWN lightweight shape — the row-level ConnectorOwner
       * conversion lives in the orchestration layer.
       */
      owner?: { ids: string[]; source: 'connect_identity' }
      /**
       * POO-513 U5: the messaging channel's state at connect time. Only
       * 'ready' is ever set here (connected implies the consumer is live);
       * 'starting'/'unavailable' ride the onChannelState hook.
       */
      channel?: { state: 'ready' | 'starting' | 'unavailable' }
    }
  | { outcome: 'cancelled'; reason: Extract<FeishuConnectFailureReason, 'user_cancelled'>; durationMs: number }
  | {
      outcome: 'failed'
      reason: Exclude<FeishuConnectFailureReason, 'user_cancelled'>
      message?: string
      /**
       * POO-576 U3: the coarse explanatory bucket (renderer's five-bucket
       * vocabulary). Driver-side type extension ONLY — the handler push
       * wiring stays with U4.
       */
      detail?: ConnectorFailureDetail
      durationMs: number
    }

export interface FeishuConnectHooks {
  /**
   * The authorization page URL is ready to open. Fires ONCE PER PAGE: the
   * create stage's page, EVERY login-round re-issue, and the message stage's
   * 补开页 all ride this hook (the host opens each in the auth window).
   */
  onVerificationUrl?: (url: string) => void
  /**
   * POO-663 U3 (FCONN-01): the create stage (`config init --new`) settled
   * WITHOUT failure — exit 0, or a non-zero exit whose state probe found the
   * app configured — and the user-scope login stage is about to start. The
   * host tears the create-page auth window down and swaps in a fresh one; the
   * login page's own URL arrives right after through `onVerificationUrl`.
   * Fires AT MOST ONCE per connect, synchronously BEFORE the first
   * `runLoginRound()`. Failure paths, the login-start path (no init stage)
   * and the already-authorized path never fire it. Hook exceptions are
   * swallowed — a broken host must not fail the connect.
   *
   * PRESENCE of this hook also arms the swap deadline below
   * (`swapLoginPageDeadlineMs`): without a host to swap the window, the old
   * single-window behavior is kept byte-identical.
   */
  onCreateStageDone?: () => void
  /**
   * POO-513 U5: message-stage channel health transitions. PRESENCE of this
   * hook ENABLES the message stage after the identity is ready — without it
   * the connect flow behaves exactly as before U5 (the handler/U7
   * orchestrator opts in; the legacy fake-CLI tests and the pre-U5 e2e
   * fake CLI have no event subcommand and must keep passing untouched).
   */
  onChannelState?: (state: 'ready' | 'starting' | 'unavailable') => void
  /**
   * POO-513 U5: every inbound owner message the consumer maps. Optional —
   * the U6/U7 orchestrator owns the gateway/owner wiring; the driver only
   * transports. (The consumer runs regardless of this hook once the stage
   * is enabled.)
   */
  onChannelEvent?: (event: FeishuInboundEvent) => void
  /**
   * POO-513 U7: invoked exactly once, right before the connected outcome —
   * ownership of the LIVE consumer transfers to the caller (the channel
   * orchestrator keeps it running after the connect session ends). POO-576
   * U3 hands over the lark-cli home plan WITH the consumer: the orchestrator
   * refreshes (health-probe ticks) and later disposes the entry it now owns.
   * Without this hook the consumer is stopped when the session finishes (the
   * U5 default: nothing outside the session holds it).
   */
  onChannelConsumer?: (consumer: FeishuMessageConsumer, homePlan: LarkCliHomePlan) => void
}

export interface FeishuConnectSession {
  /** Settles exactly once, with the terminal outcome. */
  done: Promise<FeishuConnectOutcome>
  /** Idempotent; resolves the done promise with 'cancelled'. */
  cancel(): void
  /**
   * POO-577 U4-E: true once the terminal outcome is settled. Read-only view
   * of the impl's state — the wait-strategy tests (and any future watcher)
   * check "still waiting" without awaiting the done promise.
   */
  readonly finished: boolean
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
  /**
   * P2-2（审查修复轮）: the message stage's READINESS wait deadline
   * (`event status` active consumers ≥ 1) — a never-ready consumer fails in
   * minutes, not three quarters of an hour. Default 60s. (The session-level
   * 45-minute deadline is gone since POO-577 U4-E.)
   */
  messageReadinessTimeoutMs?: number
  /**
   * POO-576 U3: force the lark-cli home SHORT-ENTRY self-check even when the
   * tool path is test-injected (cliPathOverride / POLO_TEST_LARK_CLI). The
   * default (false) keeps every legacy fake-CLI test off the alias path —
   * injected tools don't build bus sockets, so the entry would be dead
   * weight; the dedicated FROOT tests opt in explicitly.
   */
  larkCliHomeCheck?: boolean
  now?: () => number
  /**
   * POO-577 U4-E: the login-round retry backoff's initial delay (production
   * 1s, doubling, 30s cap). Tests shrink it so multi-round failure paths
   * stay fast; the cap math itself is unchanged.
   */
  retryBackoffInitialMs?: number
  /**
   * POO-663 U3: the swap deadline — how long the flow waits after the create
   * stage settled for the login page URL to arrive before declaring a visible
   * failure (「工具出错，再试一次」) instead of hanging the swallowed window
   * silently. Production 30s; tests shrink it. Armed ONLY when the host
   * provided `onCreateStageDone` (no host swap → no deadline).
   */
  swapLoginPageDeadlineMs?: number
}

/**
 * POO-663 U3: production swap deadline (30s). Expiry settles
 * failed/cli_error UNLESS the current round already admitted its URL, the
 * exchange started, or the backoff ladder owns the next round (network
 * lapses stay unlimited per POO-577; the deadline re-arms when the next
 * round actually starts).
 */
const SWAP_LOGIN_PAGE_DEADLINE_MS = 30_000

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

// ---------------------------------------------------------------------------
// POO-577 U4-E — the system-step error classification (错误分类表)
// ---------------------------------------------------------------------------

/**
 * The class of ONE failed system step (a spawn, a CLI exit) inside the
 * connect flow. Drives the verdict: immediate failure vs backoff-retry vs
 * bounded retry.
 * - `tool_broken`  工具缺失或损坏 (spawn ENOENT/ENOEXEC, 版本自检失败) → fail now.
 * - `access`       权限与磁盘 (EACCES/EPERM/ENOSPC/EROFS) → fail now.
 * - `auth_invalid` 身份或授权无效 (the tool's explicit receipt) → fail now.
 * - `network`      网络与服务 → backoff retry, unlimited, until cancel.
 * - `transient_resource` 本机资源临时不足 (EAGAIN/EMFILE/ENFILE) → retry ≤5.
 * - `indeterminate` 无法判定 (non-zero exit, no recognizable receipt) → retry ≤5.
 */
export type FeishuStepErrorClass =
  | 'tool_broken'
  | 'access'
  | 'auth_invalid'
  | 'network'
  | 'transient_resource'
  | 'indeterminate'

/** Detail bucket per class (U4-D mapping): broken tool/资源不足/无法判定 → tool_error; explicit invalid-auth receipt → not_confirmed. */
export function feishuStepClassToDetail(stepClass: FeishuStepErrorClass): ConnectorFailureDetail {
  return stepClass === 'auth_invalid' ? 'not_confirmed' : 'tool_error'
}

/** The spawn errno families, classified (错误分类表 rows 1/2/5). */
const STEP_ERRNO_CLASSES: Record<string, FeishuStepErrorClass> = {
  ENOENT: 'tool_broken',
  ENOEXEC: 'tool_broken',
  EACCES: 'access',
  EPERM: 'access',
  ENOSPC: 'access',
  EROFS: 'access',
  EAGAIN: 'transient_resource',
  EMFILE: 'transient_resource',
  ENFILE: 'transient_resource',
}

/**
 * The tool's explicit "identity or authorization invalid" receipt (错误分类表
 * row 3): an `ok:false` envelope whose error.type names auth/token/permission
 * — the same vocabulary the message channel's exit classifier pins, parsed by
 * the SAME loose envelope reader (复审 10: 一处事实一个识别器). The bare
 * exit-3 shortcut is deliberately NOT used here: the real CLI exits 3 for
 * config-state answers (not_configured) too, so only an explicit receipt
 * counts as 身份或授权无效.
 */
function isExplicitAuthInvalidReceipt(output: string): boolean {
  const envelope = parseEnvelopeLoose(output)
  if (!envelope || envelope.ok !== false) return false
  const type = typeof envelope.error?.type === 'string' ? envelope.error.type : ''
  return /auth|token|revok|unauthor|permission/i.test(type)
}

/**
 * Local-resource-exhaustion signatures a CLI may print (the EAGAIN family —
 * fork/file-table limits surface as these strings in tool output).
 */
const RESOURCE_OUTPUT_RE = /\bEAGAIN\b|\bEMFILE\b|\bENFILE\b|resource temporarily unavailable|too many open files/i

/**
 * Classify one failed system step. Spawn errnos win (they are the machine's
 * own words), then the network tail signature (the shared NETWORK_EXIT_TAIL_RE
 * — one recognizer for every network class verdict), then the printed
 * resource-exhaustion signatures, then the explicit auth-invalid receipt,
 * and everything else is `indeterminate`.
 */
export function classifyFeishuStepError(input: {
  spawnErrorCode?: string | null
  exitCode?: number | null
  output?: string
}): FeishuStepErrorClass {
  const errnoClass = input.spawnErrorCode ? STEP_ERRNO_CLASSES[input.spawnErrorCode] : undefined
  if (errnoClass) return errnoClass
  const output = input.output ?? ''
  if (NETWORK_EXIT_TAIL_RE.test(output)) return 'network'
  if (RESOURCE_OUTPUT_RE.test(output)) return 'transient_resource'
  if (isExplicitAuthInvalidReceipt(output)) return 'auth_invalid'
  return 'indeterminate'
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
   * POO-513 U5: the CLI call context for the MESSAGE channel — the same
   * instance-isolated HOME pair and the same guard-chained CLI path the
   * connect flow uses (授权域白名单 lives in the channel module's URL
   * extraction). The orchestrator (U6/U7) uses this for its own channel
   * calls (sendBotText / health probes) outside the connect session.
   */
  channelContext(accountId: string, productSpaceId: string): FeishuChannelContext {
    const home = this.instanceHomeDir(accountId, productSpaceId)
    return {
      cliPath: this.resolveCliPath(),
      home,
      env: instanceCliEnv(home),
    }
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
    // POO-576 U3: resolve the home entry BEFORE any spawn. An unavailable
    // entry (FROOT-06) settles the session right here — startConnect returns
    // an already-failed session and the flow body never runs.
    session.larkCliHomePlan = this.larkCliHomePlanFor(session, accountId, productSpaceId)
    session.onFinish(() => {
      // The entry is disposed with the session — UNLESS a message-stage
      // consumer owns the ordering (POO-576 review: its stop listener runs
      // consumer.stop() FIRST and disposes only after, so `event stop` never
      // executes against a deleted entry) or the consumer (and the plan's
      // ownership) was transferred to the orchestrator.
      if (!session.consumerTransferred && session.disposeHomeOnFinish) {
        disposeLarkCliHome(session.larkCliHomePlan)
      }
    })
    if (!session.finished) void this.runConnectFlow(session, cliPath, accountId, productSpaceId, hooks)
    return session
  }

  /** True while a device-code session is live for the scope. */
  hasActiveSession(accountId: string, productSpaceId: string): boolean {
    const key = connectorInstanceKey(accountId, productSpaceId, 'feishu')
    return this.activeSessions.has(key)
  }

  /**
   * POO-577 U4-B: the flow's OWN authorization signal for the close-guard
   * verdict — the poll loop (or the L2 exchange's clean exit, or the flow's
   * already-authorized start probe) set it the moment identity became ready.
   * The Plan's U4 前置实测 forbids an independent `auth status` probe here
   * (the CLI's config lock starves it during a live flow): this reads ONLY
   * state the flow itself observed. POO-577 复审 2: gated by the session's
   * auth-window-needed flag — while the message stage's 补开页 re-check is
   * still waiting for a grant the signal answers FALSE (identity ready alone
   * must not end the close-guard verdict; the window is the only thing that
   * can complete the flow). False when no session is live.
   */
  isSessionAuthorized(accountId: string, productSpaceId: string): boolean {
    const key = connectorInstanceKey(accountId, productSpaceId, 'feishu')
    const session = this.activeSessions.get(key)
    if (!session) return false
    return session.authorized && !session.authWindowNeeded
  }

  /**
   * The authorization page URL the live session last opened (null when no
   * live session or nothing admitted yet). The handler re-opens it on a
   * second connect click instead of failing with CONNECT_SESSION_EXISTS.
   */
  lastVerificationUrl(accountId: string, productSpaceId: string): string | null {
    const key = connectorInstanceKey(accountId, productSpaceId, 'feishu')
    return this.activeSessions.get(key)?.lastVerificationUrl ?? null
  }
  /** Cancel any live session for the scope (no-op when none). */
  cancelActiveSession(accountId: string, productSpaceId: string): void {
    const key = connectorInstanceKey(accountId, productSpaceId, 'feishu')
    this.activeSessions.get(key)?.cancel()
  }

  /**
   * POO-576 review (P2): the ONE lark-cli home entry resolver (the
   * orchestrator calls this instead of re-implementing it). Test-injected
   * tools (fake CLIs) skip the whole mechanism unless the caller opts in
   * with `larkCliHomeCheck` — a fake CLI never builds bus sockets. Throws
   * `LarkCliHomeError` when the entry cannot be provided (fail-closed; the
   * callers decide how to degrade).
   */
  resolveLarkCliHomeEntry(accountId: string, productSpaceId: string): LarkCliHomePlan {
    const realHome = this.instanceHomeDir(accountId, productSpaceId)
    const cliInjected = Boolean(this.options.cliPathOverride) || testInjectedLarkCliPath() !== null
    if (cliInjected && !this.options.larkCliHomeCheck) {
      return { home: realHome, usedAlias: false, realHome }
    }
    return resolveLarkCliHome(realHome)
  }

  /**
   * POO-576 review (P2): the boot-restore PREFLIGHT — one `--dry-run`
   * consume against the channel ctx, classified. Lets the restore path
   * reset a permission-less row BEFORE spawning a consumer that can never
   * become ready.
   */
  async runChannelPreflight(ctx: FeishuChannelContext): Promise<PreflightVerdict> {
    const result = await this.runCliWithEnv(
      ctx.ensureEnv?.() ?? ctx.env,
      ['event', 'consume', 'im.message.receive_v1', '--as', 'bot', '--dry-run'],
    )
    return classifyPreflight(result.ok, `${result.stdout}\n${result.stderr}`)
  }

  /**
   * POO-576 U3: the lark-cli home plan for one session. The real instance
   * home stays in place; only when it cannot fit a socket path does the
   * resolver build the temp short entry.
   * An unavailable entry (FROOT-06) settles the session immediately with
   * `messaging_unavailable` + detail `path_too_long` — never a dead wait
   * for a bus that cannot start.
   */
  private larkCliHomePlanFor(
    session: FeishuConnectSessionImpl,
    accountId: string,
    productSpaceId: string,
  ): LarkCliHomePlan {
    const realHome = this.instanceHomeDir(accountId, productSpaceId)
    try {
      return this.resolveLarkCliHomeEntry(accountId, productSpaceId)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // POO-576 复审: the detail bucket follows the failure KIND — ONLY the
      // entry-length self-check is path_too_long (the too-long-temp-root
      // family); an unwritable root or a foreign/tampered pre-existing entry
      // is the tool bucket.
      const detail: ConnectorFailureDetail =
        error instanceof LarkCliHomeError && error.kind === 'path_too_long' ? 'path_too_long' : 'tool_error'
      console.error(`[feishu-driver] lark-cli home entry unavailable: ${message}`)
      session.finish({
        outcome: 'failed',
        reason: 'messaging_unavailable',
        detail,
        message,
        durationMs: 0,
      })
      return { home: realHome, usedAlias: false, realHome }
    }
  }

  /**
   * POO-576 U3: the spawn env for a session CLI call — the alias entry is
   * refreshed (and rebuilt when the temp cleaner ate it) first. A refresh
   * that cannot provide the entry degrades to the REAL home: the CLI then
   * fails with its own (classified) error instead of a dangling HOME.
   */
  private cliEnv(session: FeishuConnectSessionImpl): NodeJS.ProcessEnv {
    const plan = session.larkCliHomePlan
    try {
      ensureLarkCliHome(plan)
    } catch (error) {
      console.error(
        `[feishu-driver] lark-cli home entry refresh failed; falling back to the real home: ${error instanceof Error ? error.message : String(error)}`,
      )
      return instanceCliEnv(plan.realHome)
    }
    return instanceCliEnv(plan.home)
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
    return parseAuthStatusAuthorized(`${result.stdout}\n${result.stderr}`)
  }

  /**
   * POO-513 U6: the connecting user's platform identity from the instance's
   * `auth status --json` (boot backfill for connected rows without an
   * owner). Null when the CLI fails or the envelope carries no identity —
   * the backfill then leaves the row untouched (claim-code fallback).
   */
  async readOwnerIdentity(accountId: string, productSpaceId: string): Promise<{ openId?: string; userId?: string } | null> {
    const result = await this.runCli(accountId, productSpaceId, ['auth', 'status', '--json'])
    if (!result.ok) return null
    return parseAuthStatusOwner(`${result.stdout}\n${result.stderr}`)
  }

  /**
   * `docs +search --query <q> --as user` — `--as user` is ALWAYS explicit and
   * the query rides the `--query` FLAG: the real CLI rejects a bare positional
   * (exit 5, "positional not supported"), so the query is never a free token.
   */
  async search(accountId: string, productSpaceId: string, query: string): Promise<FeishuSearchResult> {
    const result = await this.runCli(accountId, productSpaceId, ['docs', '+search', '--query', query, '--as', 'user'])
    // 成败按信封的 `ok` 字段判 (falls back to the exit code): the real CLI
    // answers `{"ok":false,...}` on a refused search even with exit 0 — and
    // routes SOME envelopes to stderr (every stream is captured; the verdict
    // reads the combined output, content prefers stdout).
    const output = `${result.stdout}\n${result.stderr}`
    if (!result.ok || !isFeishuEnvelopeOk(output)) throw new Error('CONNECT_FETCH_FAILED')
    const hits = parseSearchEnvelope(result.stdout)
    return { hits: hits.length > 0 ? hits : parseSearchEnvelope(output) }
  }

  /** `docs +fetch --doc <url|token> --doc-format markdown --as user`. */
  async fetchDocument(accountId: string, productSpaceId: string, urlOrToken: string): Promise<FeishuFetchResult> {
    const result = await this.runCli(
      accountId,
      productSpaceId,
      ['docs', '+fetch', '--doc', urlOrToken, '--doc-format', 'markdown', '--as', 'user'],
    )
    const output = `${result.stdout}\n${result.stderr}`
    if (!result.ok || !isFeishuEnvelopeOk(output)) throw new Error('CONNECT_FETCH_FAILED')
    const fromStdout = parseFetchEnvelope(result.stdout)
    return fromStdout.markdown ? fromStdout : parseFetchEnvelope(output)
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
    // POO-576 U3: the session's HOME plan was resolved in startConnect —
    // every spawn below runs with plan.home (the alias link path when the
    // real home is too deep for a bus socket path).
    if (session.finished) return
    const plan = session.larkCliHomePlan
    const home = plan.home
    try {
      // HOME and XDG_CONFIG_HOME both point INTO the isolated home; the dirs
      // must exist before the CLI writes its config. POO-576 U3: the chain
      // is created through the REAL home — mkdir(2) cannot create
      // directories THROUGH a (possibly dangling) alias symlink.
      mkdirSync(join(plan.realHome, '.config'), { recursive: true, mode: 0o700 })
    } catch (error) {
      session.finish({
        outcome: 'failed',
        reason: 'spawn_failed',
        message: error instanceof Error ? error.message : String(error),
        durationMs: 0,
      })
      return
    }

    // POO-486 真机修复: the CLI defaults its DPoP master key to the macOS
    // Keychain — a GUI-spawned child pops a system Keychain dialog on the
    // user's screen ("找不到用于储存 master.key 的钥匙串"), and a
    // keychain-held key would also SURVIVE the scorched-earth home burn,
    // defeating instance isolation. `config keychain-downgrade` on a FRESH
    // home is dialog-free (verified live): it generates the master key INTO
    // the home — the path is HOME-relative, so it lands inside the instance
    // home — and pins every subsequent read there. ~150ms, once per connect;
    // a failed downgrade only restores the old behavior, never fails the
    // connect itself.
    try {
      await this.runCliIn(home, ['config', 'keychain-downgrade'], session)
      if (session.finished) return
    } catch {
      // Best-effort — see above.
    }

    const startedAt = this.options.now?.() ?? Date.now()

    // POO-486 acceptance fix: decide the stage from the home's CURRENT state
    // instead of always running `config init --new` (which would create a
    // duplicate Feishu app for anyone whose home already has one). The CLI's
    // own two-command design maps to three stages:
    //   not configured          → config init --new   (create app, page 1)
    //   app created, no user id → auth login          (user scopes, page 2)
    //   user identity ready     → connected instantly (no pages at all)
    let stage: 'init' | 'login'
    let userReadyAlready = false
    try {
      const probe = await this.runCliIn(home, ['auth', 'status', '--json'], session)
      if (session.finished) return
      // The REAL CLI routes the not_configured envelope to STDERR when
      // XDG_CONFIG_HOME is set (stdout stays empty, exit 3) and to stdout
      // otherwise — the stage verdict reads the COMBINED output.
      const probeOutput = `${probe.stdout}\n${probe.stderr}`
      const notConfigured = /not_configured/.test(probeOutput)
      userReadyAlready = notConfigured ? false : parseAuthStatusAuthorized(probeOutput)
      stage = notConfigured ? 'init' : 'login'
    } catch (error) {
      session.finish({
        outcome: 'failed',
        reason: 'spawn_failed',
        message: error instanceof Error ? error.message : String(error),
        durationMs: 0,
      })
      return
    }
    if (userReadyAlready) {
      // POO-577 U4-B: identity is already ready — the close-guard verdict can
      // trust it the moment it asks.
      session.noteAuthorized()
      // POO-513 U5: with the message stage enabled the flow does NOT stop at
      // identity — the messaging half still has to come up before the row
      // may flip green.
      if (hooks.onChannelState) {
        await this.runMessageStage(session, cliPath, accountId, productSpaceId, hooks, startedAt)
        return
      }
      session.finish({ outcome: 'connected', durationMs: 0 })
      return
    }

    // POO-577 U4-E: the 45-minute hard deadline is gone — the flow waits as
    // long as the auth window is open; the exits are the user's cancel, the
    // close-guard verdict (handler-side), or a classified permanent failure.

    // verification_url comes off the CLI output (tolerant parser — the
    // acceptance run pins the real envelope; the fake-double tests pin this
    // parser). The real CLI prints the QR art AND the verification URL on
    // STDERR ("打开以下链接配置应用: https://open.feishu.cn/page/cli?…") and
    // keeps stdout empty the whole wait — both streams are buffered and
    // scanned, and re-extraction in the poll loop below guarantees the hook
    // fires exactly once no matter which ordering wins.
    let verificationUrl: string | null = null
    let stdoutBuffer = ''
    let stderrBuffer = ''

    const admitVerificationUrl = (found: string | null): void => {
      if (!found || verificationUrl) return
      // 授权 URL 白名单: only the official domains ever reach the system
      // browser. A rejected URL does NOT consume the slot — a later
      // whitelisted one (e.g. from the JSON line after a chatty log) still
      // opens the flow.
      if (!isAllowedFeishuAuthUrl(found)) return
      verificationUrl = found
      session.noteVerificationUrl(found)
      // Full URL on purpose: the acceptance walkthrough may need to deliver
      // the page manually when LaunchServices is wedged; a pairing user_code
      // is worthless without the live CLI session holding it.
      console.error(`[feishu-driver] verification URL admitted: ${found}`)
      try {
        hooks.onVerificationUrl?.(found)
      } catch {
        // A broken browser-open hook must not fail the connect itself.
      }
    }
    const admitStreamChunk = (chunk: Buffer, target: 'stdout' | 'stderr'): void => {
      if (session.finished) return
      if (target === 'stdout') {
        stdoutBuffer += String(chunk)
        if (stdoutBuffer.length > 8 * 1024 * 1024) stdoutBuffer = stdoutBuffer.slice(-1024 * 1024)
        admitVerificationUrl(extractVerificationUrl(stdoutBuffer))
      } else {
        stderrBuffer += String(chunk)
        if (stderrBuffer.length > 1024 * 1024) stderrBuffer = stderrBuffer.slice(-512 * 1024)
        admitVerificationUrl(extractVerificationUrl(stderrBuffer))
      }
    }

    // ------------------------------------------------------------------
    // POO-486 真机契约（the deep one): the real CLI's user login is
    // TWO commands, not one. `auth login --no-wait --json` (L1) prints the
    // device-code JSON — { device_code, expires_in, verification_url } — and
    // EXITS at once; opening the page alone grants NOTHING. The exchange
    // that actually stores the user identity is a separate BLOCKING call,
    // `auth login --device-code <device_code>` (L2), which returns once the
    // user authorizes (or the code expires, ~10 min). The driver therefore
    // runs login rounds: L1 opens the page, L2 waits for the user, and a
    // nonzero L2 (expired/denied) re-issues a FRESH page in the same window
    // (no cap — the 45-minute deadline is gone, POO-577 U4-E). `auth status`
    // flips ready only after L2 stored the
    // tokens — which is why a poll-only driver never saw green.
    // ------------------------------------------------------------------
    let loginRounds = 0
    let loginBackoffMs = this.options.retryBackoffInitialMs ?? CONNECT_RETRY_BACKOFF_INITIAL_MS
    let consecutiveStepFailures = 0
    // POO-577 复审 10: one scheduled re-issue at a time — the L1 'error' and
    // 'close' events can both fire for one failed spawn; without this flag
    // they would chain TWO concurrent round chains.
    let loginRoundScheduled = false
    // ------------------------------------------------------------------
    // POO-663 U3: the auth-window swap (create page → login page) and its
    // deadline. The flow itself never touches windows — it only SIGNALS the
    // host (onCreateStageDone, right before the first login round) and keeps
    // a bounded deadline so a swapped-away window whose login page never
    // arrives fails VISIBLY (工具出错 → 再试一次) instead of hanging forever.
    // ------------------------------------------------------------------
    const swapDeadlineMs = this.options.swapLoginPageDeadlineMs ?? SWAP_LOGIN_PAGE_DEADLINE_MS
    /** The deadline exists ONLY when a host actually swaps the window. */
    const swapDeadlineArmed = typeof hooks.onCreateStageDone === 'function'
    /** The create stage settled and the host hook fired (the swap is happening). */
    let createStageSettled = false
    let swapDeadlineTimer: ReturnType<typeof setTimeout> | null = null
    /**
     * The LIVE round's page URL (the plan's 兜底只认「被采纳」的 URL). Hoisted
     * to flow scope so the deadline callback can read it; reset at each round
     * start — the ladder's between-rounds gap is exempted via
     * `loginRoundScheduled`, not via stale round state.
     */
    let admittedRoundUrl: string | null = null
    /**
     * The LIVE round's device-code exchange flag (POO-577 shape, hoisted for
     * the deadline callback; reset at each round start — per-round read, no
     * sticky flag).
     */
    let exchangeStarted = false
    /** The LIVE round's L1 child — the session's transient slot races the poll loop. */
    let currentL1: ChildProcess | null = null
    /** The most recent classified login-stage step failure (the deadline's detail bucket). */
    let lastLoginStepClass: FeishuStepErrorClass | null = null
    const clearSwapDeadline = (): void => {
      if (swapDeadlineTimer) {
        clearTimeout(swapDeadlineTimer)
        swapDeadlineTimer = null
      }
    }
    const armSwapDeadline = (): void => {
      if (!swapDeadlineArmed) return
      clearSwapDeadline()
      swapDeadlineTimer = setTimeout(() => {
        swapDeadlineTimer = null
        if (session.finished) return
        // The backoff ladder owns the next round (a network lapse — POO-577
        // keeps it unlimited until cancel): NOT a settle. And the ladder is
        // not an endpoint — runLoginRound re-arms this deadline when the next
        // round actually starts.
        if (loginRoundScheduled) {
          console.error('[feishu-driver] swap deadline hit while a login round is already scheduled — the backoff ladder owns the wait')
          return
        }
        // The current round made progress (its page was admitted / the
        // device-code exchange is running) — the wait is legitimate.
        if (admittedRoundUrl !== null || exchangeStarted) return
        // Best-effort SIGTERM of the CURRENT L1 before settling: the poll
        // loop keeps overwriting the session's transient-child slot, so the
        // session cleanup alone cannot be relied on to kill it.
        if (currentL1 && currentL1.exitCode === null && currentL1.signalCode === null) {
          try {
            currentL1.kill('SIGTERM')
          } catch {
            // Already gone.
          }
        }
        session.finish({
          outcome: 'failed',
          reason: 'cli_error',
          detail: feishuStepClassToDetail(lastLoginStepClass ?? 'indeterminate'),
          message: `login page never arrived within ${swapDeadlineMs}ms after the create stage (auth window swap deadline)`,
          durationMs: (this.options.now?.() ?? Date.now()) - startedAt,
        })
      }, swapDeadlineMs)
      swapDeadlineTimer.unref?.()
    }
    // Every exit path (connected / cancelled / failed / quit) stops the timer.
    session.onFinish(clearSwapDeadline)
    /**
     * POO-663 U3: the create stage ended without failure — log the settle
     * (FCONN-02 取数: this line and the later「login page admitted」line
     * bracket the window-swap gap), notify the host, and start the deadline.
     */
    const noteCreateStageDone = (initExitCode: number | null): void => {
      console.error(`[feishu-driver] create stage settled (init exit ${initExitCode ?? 'unknown'}) after ${Math.round((this.options.now?.() ?? Date.now()) - startedAt)}ms — swapping the auth window`)
      createStageSettled = true
      try {
        hooks.onCreateStageDone?.()
      } catch {
        // A broken host hook must not fail the connect itself.
      }
      armSwapDeadline()
    }
    /**
     * POO-577 U4-E: the next login round after a lapsed page — backoff 1s →
     * 30s cap (doubling). The session's cancel (or any settle) wakes the
     * sleep early and the `finished` guard stops the chain.
     */
    const scheduleLoginRound = (message: string): void => {
      console.error(`[feishu-driver] ${message}`)
      if (session.finished || loginRoundScheduled) return
      loginRoundScheduled = true
      const delay = loginBackoffMs
      loginBackoffMs = Math.min(loginBackoffMs * 2, CONNECT_RETRY_BACKOFF_MAX_MS)
      console.error(`[feishu-driver] re-issuing the login page in ${delay}ms`)
      void sleep(session, delay).then(() => {
        loginRoundScheduled = false
        if (!session.finished) runLoginRound()
      })
    }
    /**
     * POO-577 U4-E: ONE classified failed system step (错误分类表). Broken
     * tool / access / explicit invalid-auth receipt fail the connect NOW
     * (detail tool_error / tool_error / not_confirmed); network-shaped
     * failures retry forever (backoff, until the user cancels);
     * transient-resource and indeterminate failures retry but fail after 5
     * consecutive rounds.
     */
    const stepFailure = (stepClass: FeishuStepErrorClass, message: string): void => {
      console.error(`[feishu-driver] ${message} (step class: ${stepClass})`)
      // POO-663 U3: the deadline settle's detail bucket follows the MOST
      // RECENT classified step (Plan interface spec: lastLoginStepClass).
      lastLoginStepClass = stepClass
      if (session.finished) return
      const failNow = (): void => {
        session.finish({
          outcome: 'failed',
          reason: 'cli_error',
          detail: feishuStepClassToDetail(stepClass),
          message,
          durationMs: (this.options.now?.() ?? Date.now()) - startedAt,
        })
      }
      if (stepClass === 'tool_broken' || stepClass === 'access' || stepClass === 'auth_invalid') {
        failNow()
        return
      }
      if (stepClass === 'transient_resource' || stepClass === 'indeterminate') {
        consecutiveStepFailures += 1
        if (consecutiveStepFailures >= CONNECT_STEP_MAX_CONSECUTIVE_FAILURES) {
          failNow()
          return
        }
      } else {
        // Network-shaped: retry without a cap; it also breaks the
        // consecutive-failure streak (FROOT-07 discipline).
        consecutiveStepFailures = 0
      }
      scheduleLoginRound(`${message} — retrying`)
    }
    const runLoginRound = (): void => {
      if (session.finished) return
      loginRounds += 1
      // POO-663 U3: fresh per-round state for the swap deadline (per-round
      // read, no sticky flags), and the deadline re-arms for THIS round — a
      // ladder-exempted expiry must not leave the following round unwatched.
      admittedRoundUrl = null
      exchangeStarted = false
      if (createStageSettled) armSwapDeadline()
      // Each round opens ITS OWN page (create → authorize walks page 1 then
      // page 2; an expired/denied round re-issues a fresh page). This is
      // deliberately NOT the init-stage URL slot above — that one only ever
      // holds the FIRST page, and routing later rounds through it would
      // silently drop every following page. One page PER round: pipe chunks
      // can split the envelope mid-URL, so a partial match yields to a
      // longer extraction of the SAME url and only that fires the hook.
      const admitRoundUrl = (found: string | null): void => {
        if (!found) return
        if (!isAllowedFeishuAuthUrl(found)) return
        const fire = (url: string): void => {
          console.error(`[feishu-driver] login page admitted: ${url}`)
          try {
            hooks.onVerificationUrl?.(url)
          } catch {
            // A broken browser-open hook must not fail the connect itself.
          }
        }
        if (admittedRoundUrl) {
          if (found === admittedRoundUrl || found.startsWith(admittedRoundUrl) || admittedRoundUrl.startsWith(found)) {
            if (found.length > admittedRoundUrl.length) {
              admittedRoundUrl = found
              session.noteVerificationUrl(found)
              fire(found)
            }
            return
          }
        }
        admittedRoundUrl = found
        session.noteVerificationUrl(found)
        fire(found)
      }
      let roundOut = ''
      let deviceCode: string | null = null
      const startExchange = (): void => {
        if (session.finished || exchangeStarted || !deviceCode) return
        exchangeStarted = true
        let l2: ChildProcess
        try {
          l2 = spawn(cliPath, ['auth', 'login', '--device-code', deviceCode], {
            env: this.cliEnv(session),
            stdio: ['ignore', 'pipe', 'pipe'],
          })
        } catch {
          return
        }
        // The exchange is THE long-running child of the login stage — it
        // must die with the session (cancel / deadline / quit).
        session.attachStageChild(l2)
        l2.on('error', (error) => {
          // POO-577 U4-E: a spawn-level failure (ENOENT/EACCES/…) is a
          // classified system step, not an official-flow lapse.
          if (session.finished) return
          stepFailure(
            classifyFeishuStepError({ spawnErrorCode: (error as NodeJS.ErrnoException).code ?? null }),
            `device-code exchange spawn error: ${error.message}`,
          )
        })
        l2.on('close', (code) => {
          if (session.finished) return
          if (code === 0) {
            // Tokens stored — the flow's OWN authorization signal for the
            // close-guard verdict; the poll confirms right after.
            // POO-577 复审 10: a SUCCESSFUL round resets the backoff ladder
            // (the next lapse starts at 1s again, not wherever it drifted).
            loginBackoffMs = this.options.retryBackoffInitialMs ?? CONNECT_RETRY_BACKOFF_INITIAL_MS
            consecutiveStepFailures = 0
            session.noteAuthorized()
            return
          }
          // POO-577 U4-E-3: official-flow lapse — the exchange WAITS for the
          // user's grant and ends nonzero when the code expires. Re-issue a
          // fresh page automatically (backoff), no failure toast, no cap.
          scheduleLoginRound(`device-code exchange exited ${code ?? 'signal ' + String(l2.signalCode)} — re-issuing a fresh login page`)
        })
      }
      let l1: ChildProcess
      try {
        l1 = spawn(cliPath, ['auth', 'login', '--domain', 'docs,drive,wiki', '--no-wait', '--json'], {
          env: this.cliEnv(session),
          stdio: ['ignore', 'pipe', 'pipe'],
        })
      } catch {
        return
      }
      session.attachTransientChild(l1)
      // POO-663 U3: the deadline's best-effort SIGTERM targets THIS child
      // (the poll loop overwrites the session's transient slot above).
      currentL1 = l1
      l1.on('error', (error) => {
        // POO-577 U4-E: a spawn-level failure is a classified system step.
        if (session.finished) return
        stepFailure(
          classifyFeishuStepError({ spawnErrorCode: (error as NodeJS.ErrnoException).code ?? null }),
          `auth login spawn error: ${error.message}`,
        )
      })
      const admitRoundChunk = (raw: string): void => {
        if (session.finished) return
        roundOut += raw
        if (roundOut.length > 1024 * 1024) roundOut = roundOut.slice(-512 * 1024)
        admitRoundUrl(extractVerificationUrl(roundOut))
        if (!deviceCode) {
          const envelope = parseFirstJsonObject(roundOut)
          const candidate = envelope?.['device_code']
          if (typeof candidate === 'string' && candidate.trim()) deviceCode = candidate.trim()
        }
      }
      l1.stdout?.on('data', (chunk: Buffer) => admitRoundChunk(String(chunk)))
      l1.stderr?.on('data', (chunk: Buffer) => {
        // The real --json envelope rides stdout, but chatty stderr still
        // gets the same tolerant scan (双流纪律).
        admitRoundChunk(String(chunk))
      })
      l1.on('close', (code) => {
        if (session.finished) return
        if (code !== 0) {
          // POO-577 U4-E: classify the failed system step (错误分类表) —
          // network lapses retry without a cap (backoff), an explicit
          // invalid-auth receipt fails now (not_confirmed), tool/permission
          // problems fail now, and anything unrecognizable retries up to 5
          // consecutive rounds before failing with the tool bucket.
          const stepClass = classifyFeishuStepError({ exitCode: code, output: roundOut })
          // POO-577 二轮 4②: the network signature wins FIRST (the exit
          // classifier's own order — an offline machine's exit 3 is an
          // offline spell, not a revoked identity; same shape as
          // classifyConsumerExit).
          if (stepClass === 'network') {
            stepFailure(stepClass, `auth login --no-wait exited ${code ?? 'unknown'} (network)`)
            return
          }
          // POO-577 复审 7: exit 3 from `auth login --no-wait` is the tool's
          // explicit refusal (the login stage never answers not_configured —
          // that shape belongs to `auth status`) — 身份或授权无效, fail NOW
          // with not_confirmed instead of burning 5 re-issue rounds on an
          // unparseable receipt. The exit code rides the message.
          if (code === 3) {
            stepFailure('auth_invalid', 'auth login --no-wait exited 3 (the tool refused the login — identity or authorization invalid)')
            return
          }
          stepFailure(
            stepClass,
            `auth login --no-wait exited ${code ?? 'unknown'}`,
          )
          return
        }
        // L1 printed and exited; run the exchange for the user's grant.
        startExchange()
      })
    }

    if (stage === 'login') {
      // No long-running stage child here — the login round owns the child
      // lifecycle (L1 exits at once, L2 blocks for the user's grant).
      runLoginRound()
    } else {
      // POO-577 二轮 1（撤回复审 6 的建应用重试）: a network-shaped init exit
      // fails IMMEDIATELY with the network bucket — the retry variant read
      // the ever-growing stage buffers (one network word ⇒ retry forever),
      // re-ran the create stage without a state probe (duplicate apps), and
      // dropped the fresh page URL (the user stayed on a dead page). The
      // toast says 网络不稳定 with 再试一次 — the user retries instead.
      let child: ChildProcess
      try {
        child = spawn(cliPath, ['config', 'init', '--new'], {
          env: this.cliEnv(session),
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
      session.attachStageChild(child)

      child.stdout?.on('data', (chunk: Buffer) => admitStreamChunk(chunk, 'stdout'))
      child.stderr?.on('data', (chunk: Buffer) => admitStreamChunk(chunk, 'stderr'))

      child.on('error', (error) => {
        if (session.finished) return
        // POO-577 U4-E: the create-stage spawn failure is a classified
        // system step (工具缺失/权限/…) — the detail bucket follows it.
        const stepClass = classifyFeishuStepError({
          spawnErrorCode: (error as NodeJS.ErrnoException).code ?? null,
        })
        session.finish({
          outcome: 'failed',
          reason: 'spawn_failed',
          detail: feishuStepClassToDetail(stepClass),
          message: error instanceof Error ? error.message : String(error),
          durationMs: (this.options.now?.() ?? Date.now()) - startedAt,
        })
      })

      child.on('close', (code) => {
        if (session.finished) return
        if (code !== 0) {
          // POO-577 二轮 1: a network-shaped init exit fails NOW with the
          // network bucket (no create-stage retry — the exit code stays in
          // the message for the diag).
          if (NETWORK_EXIT_TAIL_RE.test(`${stdoutBuffer}\n${stderrBuffer}`)) {
            session.finish({
              outcome: 'failed',
              reason: 'cli_exit',
              detail: 'network',
              message: `config init exited ${code ?? 'unknown'} (network)`,
              durationMs: (this.options.now?.() ?? Date.now()) - startedAt,
            })
            return
          }
          // 看状态不看退出码: the real CLI may end the init stage WITHOUT a
          // clean exit 0 after the app was actually created (a nonzero
          // completion code, or the process getting SIGTERM'd by an app
          // restart / external cleanup moments after the user clicked 创建).
          // Trust the STATE: if the home now has a configured app (auth status
          // is no longer not_configured), the create stage IS done — chain the
          // user-scope login instead of failing a flow the user just half
          // finished. Only a still-unconfigured home is a real failure.
          console.error(
            `[feishu-driver] config init exited ${code ?? 'signal ' + String(child.signalCode)} after ${Math.round(((this.options.now?.() ?? Date.now()) - startedAt))}ms; stderr tail: ${stderrBuffer.trim().slice(-400) || '(empty)'}`,
          )
          void (async () => {
            try {
              const probe = await this.runCliIn(home, ['auth', 'status', '--json'], session)
              if (session.finished) return
              const stillUnconfigured = /not_configured/.test(`${probe.stdout}\n${probe.stderr}`)
              if (stillUnconfigured) {
                session.finish({
                  outcome: 'failed',
                  reason: 'cli_exit',
                  message: `config init exited ${code ?? 'unknown'}`,
                  durationMs: (this.options.now?.() ?? Date.now()) - startedAt,
                })
                return
              }
              console.error('[feishu-driver] init closed without exit 0 but the app is configured — chaining auth login')
              // POO-663 U3: a non-zero init exit whose state probe found the
              // app configured is ALSO a settled create stage — the host
              // swaps the window here too (acceptance 2: the swap lands
              // before the login URL).
              noteCreateStageDone(code)
              runLoginRound()
            } catch {
              // Probe infrastructure failure — fall back to the honest failure.
              if (!session.finished) {
                session.finish({
                  outcome: 'failed',
                  reason: 'cli_exit',
                  message: `config init exited ${code ?? 'unknown'}`,
                  durationMs: (this.options.now?.() ?? Date.now()) - startedAt,
                })
              }
            }
          })()
          return
        }
        // POO-486 smoothness chain: app creation settled — fire the user-scope
        // auth login page immediately (page 2 opens; the user never returns to
        // Polo between the two steps). POO-663 U3: the host swaps the auth
        // window BEFORE the login round opens the new page (FCONN-01) — the
        // stale create page has nothing left to show.
        noteCreateStageDone(code)
        runLoginRound()
      })
    }

    // Poll authorization status until connected / cancelled (no deadline —
    // POO-577 U4-E: the wait lives as long as the auth window is open).
    while (!session.finished) {
      // Ordering-proof URL pickup: if the poll result landed before the
      // stdout 'data' event, the buffered stream still yields the URL.
      if (!verificationUrl) admitVerificationUrl(extractVerificationUrl(stdoutBuffer))
      const authorized = await this.pollAuthorizedSafe(session, accountId, productSpaceId, home)
      if (session.finished) break
      if (authorized) {
        // POO-577 U4-B: the flow's own authorization signal — sticky for the
        // close-guard verdict.
        session.noteAuthorized()
        // POO-513 U5: identity ready. With the message stage enabled the
        // flow continues into the messaging half; without it, byte-identical
        // legacy behavior.
        if (hooks.onChannelState) {
          await this.runMessageStage(session, cliPath, accountId, productSpaceId, hooks, startedAt)
        } else {
          session.finish({ outcome: 'connected', durationMs: (this.options.now?.() ?? Date.now()) - startedAt })
        }
        break
      }
      await sleep(session, this.options.authPollIntervalMs ?? AUTH_POLL_INTERVAL_MS)
    }
  }

  // ------------------------------------------------------------------
  // POO-513 U5 — the message stage (identity ready → channel ready)
  // ------------------------------------------------------------------

  /**
   * The messaging half of the connect flow (Plan §1.4). Runs ONLY when the
   * caller opted in via hooks.onChannelState:
   *   1. dry-run preflight — ok → proceed; missing permission (+ official
   *      link) → open the 补开页 via onVerificationUrl and re-check every
   *      2.5s until it flips (NO deadline — POO-577 U4-E: the user may
   *      confirm any time while the window is open; the session's cancel is
   *      the exit);
   *      anything else → messaging_unavailable (the home burns handler-side
   *      like any other failure);
   *   2. spawn the event consumer (stdin stays open) and wait for readiness
   *      (`event status` active consumers ≥ 1, bounded by its own short
   *      readiness deadline — P2-2);
   *   3. resolve the owner identity from `auth status` and finish connected
   *      with owner + channel.
   * Cancel-safe throughout: session.finish kills the transient CLI children
   * and stops the consumer via the finish listener.
   */
  private async runMessageStage(
    session: FeishuConnectSessionImpl,
    cliPath: string,
    accountId: string,
    productSpaceId: string,
    hooks: FeishuConnectHooks,
    flowStartedAt: number,
  ): Promise<void> {
    const onChannelState = hooks.onChannelState
    if (!onChannelState) return
    onChannelState('starting')
    // POO-576 U3: the consumer runs under the session's home plan (the alias
    // link path when the real home is too deep) — same env every spawn uses.
    const plan = session.larkCliHomePlan
    const home = plan.home
    let lastVerificationUrl: string | null = null
    const openGrantPage = (url: string | null): void => {
      if (!url || url === lastVerificationUrl) return
      lastVerificationUrl = url
      session.noteVerificationUrl(url)
      console.error(`[feishu-driver] messaging preflight needs a grant; opening: ${url}`)
      try {
        hooks.onVerificationUrl?.(url)
      } catch {
        // A broken browser-open hook must not fail the stage.
      }
    }

    // The consumer dies with the session (cancel / deadline / app quit) —
    // UNLESS the connected path transfers it (POO-513 U7: the orchestrator
    // keeps the channel alive after the connect session ends).
    let consumerTransferred = false
    // N2（修复轮 2）: the CLI's stderr `[event] ready` line is the PRIMARY
    // readiness signal (second-level); the `event status` poll is the
    // fallback for CLIs that never print it.
    let consumerReadySignaled = false
    const consumer = new FeishuMessageConsumer({
      // POO-576 review (P2): every consumer spawn re-resolves the env through
      // the session's cliEnv — a temp entry the temp cleaner ate is rebuilt
      // (ensureLarkCliHome) instead of spawning against a dangling HOME.
      ctx: { cliPath, home, env: this.cliEnv(session), ensureEnv: () => this.cliEnv(session) },
      onEvent: (event) => {
        try {
          hooks.onChannelEvent?.(event)
        } catch {
          // Handler exceptions must not kill the consumer loop.
        }
      },
      onReady: () => { consumerReadySignaled = true },
      logger: {
        info: (message, meta) => console.log('[feishu-driver]', message, meta ?? ''),
        warn: (message, meta) => console.warn('[feishu-driver]', message, meta ?? ''),
        error: (message, meta) => console.error('[feishu-driver]', message, meta ?? ''),
      },
    })
    // POO-576 review (P2): the session's own finish-time disposal is handed
    // over to THIS listener — dispose runs strictly AFTER consumer.stop()
    // (the CLI's `event stop` one-shots must never run against a deleted
    // entry). The orchestrator-owned (transferred) case skips both.
    session.disposeHomeOnFinish = false
    // POO-576 复审 (P2): stop EXACTLY once — a stop racing the session
    // finish used to run the `event stop` daemon one-shots TWICE (4 extra
    // CLI processes, and the second pair races the handler's home burn).
    let consumerStopped = false
    const stopConsumerOnce = (): Promise<void> => {
      if (consumerStopped) return Promise.resolve()
      consumerStopped = true
      return consumer.stop()
    }
    const stopListener = session.onFinish(() => {
      if (!consumerTransferred) {
        void stopConsumerOnce().finally(() => disposeLarkCliHome(plan))
      }
    })

    // P2-1（审查修复轮）: the failure settlement WAITS for the consumer's
    // own stop (stdin → 3s grace → `event stop` daemon one-shots) BEFORE
    // the session settles — the handler burns the instance home on the
    // failed outcome, and a fire-and-forget stop used to race the burn
    // (the daemon stop then ran against a deleted home → orphan bus).
    const failMessaging = async (message: string, detail?: ConnectorFailureDetail): Promise<void> => {
      await stopConsumerOnce()
      session.finish({
        outcome: 'failed',
        reason: 'messaging_unavailable',
        ...(detail ? { detail } : {}),
        message,
        durationMs: (this.options.now?.() ?? Date.now()) - flowStartedAt,
      })
    }

    // P2-2（审查修复轮）+ N2（修复轮 2）: the readiness wait gets its own
    // SHORT deadline, ANCHORED AT CONSUMER START (not at the message-stage
    // start) — a human 补开 grant that takes longer than the readiness
    // budget must not consume the readiness window before it even opens.
    const readinessTimeoutMs = this.options.messageReadinessTimeoutMs ?? 60_000
    // POO-577 复审 6: network-shaped step failures inside the message stage
    // ride the same error-classification backoff as the login rounds.
    let preflightBackoffMs = this.options.retryBackoffInitialMs ?? CONNECT_RETRY_BACKOFF_INITIAL_MS

    // ---- 1. dry-run preflight (with the 补开页 re-check loop) ----
    for (;;) {
      if (session.finished) return
      const probe = await this.runCliIn(home, ['event', 'consume', 'im.message.receive_v1', '--as', 'bot', '--dry-run'], session)
      if (session.finished) return
      const probeOutput = `${probe.stdout}\n${probe.stderr}`
      const verdict: PreflightVerdict = classifyPreflight(probe.ok, probeOutput)
      if (verdict.kind === 'ok') {
        // POO-577 复审 2: identity + permission are local now — the window
        // no longer matters to THIS flow (the close-guard may trust the
        // authorization signal again).
        session.noteAuthWindowNotNeeded()
        break
      }
      if (verdict.kind === 'missing_permission') {
        // POO-577 U4-E: 缺权限且带有白名单链接 → open the 补开页 and keep
        // re-checking with NO deadline — the user may confirm any time while
        // the window is open; the session's cancel is the exit. POO-577
        // 二轮 3: ONLY this branch gates the authorization signal off — a
        // close while the 补开页 waits IS a user cancel; a close during the
        // preflight's own network backoff (below) still reads as authorized.
        session.noteAuthWindowNeeded()
        // WITHOUT an official link there is nothing the user can complete —
        // fail fast.
        if (!verdict.url) {
          await failMessaging('messaging preflight needs a grant but no official link was offered')
          return
        }
        openGrantPage(verdict.url)
        await sleep(session, this.options.authPollIntervalMs ?? AUTH_POLL_INTERVAL_MS)
        continue
      }
      // POO-577 复审 6: a network-shaped preflight failure is NOT a dead
      // preflight — back off and re-run (错误分类表 网络与服务: 不限次数，直到取消).
      if (NETWORK_EXIT_TAIL_RE.test(probeOutput)) {
        const delay = preflightBackoffMs
        preflightBackoffMs = Math.min(preflightBackoffMs * 2, CONNECT_RETRY_BACKOFF_MAX_MS)
        console.error(`[feishu-driver] messaging preflight failed with a network signature (${verdict.message ?? 'network'}); retrying in ${delay}ms`)
        await sleep(session, delay)
        continue
      }
      await failMessaging(`messaging preflight failed: ${verdict.message}`)
      return
    }
    if (session.finished) return

    // ---- 2. consumer + readiness ----
    const readinessStartedAt = this.options.now?.() ?? Date.now()
    // POO-577 复审 6: re-armable — a network-shaped exit at the deadline
    // extends the window instead of failing (see the loop below).
    let readinessDeadlineAt = readinessStartedAt + readinessTimeoutMs
    consumer.start()

    // ---- 3. owner identity ----
    const resolveOwnerIds = async (): Promise<string[]> => {
      const status = await this.runCliIn(home, ['auth', 'status', '--json'], session)
      if (session.finished) return []
      const owner = parseAuthStatusOwner(`${status.stdout}\n${status.stderr}`)
      const ids = [owner?.openId, owner?.userId].filter((id): id is string => Boolean(id))
      return ids
    }

    // POO-576 U3 (FROOT-07): consecutive readiness-loop rounds in which the
    // consumer sat DEAD with a non-revoked, non-network exit signature —
    // a crash-looping tool never reaches readiness by retrying.
    let notReadyExitRounds = 0

    for (;;) {
      if (session.finished) return
      if ((this.options.now?.() ?? Date.now()) > readinessDeadlineAt) {
        // POO-577 复审 6: a deadline reached while the consumer just died a
        // NETWORK-shaped death is an offline spell, not a broken tool — back
        // off and re-arm the window (错误分类表: 网络类不限次数，直到取消).
        // POO-577 二轮 2: the re-arm requires the consumer to be DOWN with a
        // PENDING restart right now — `lastExit` survives restarts, so a
        // merely alive-but-not-ready consumer (one old network exit in its
        // history) must NOT re-arm forever; it fails on the deadline like
        // any other never-ready case (same guard shape as the
        // notReadyExitRounds counter below).
        const deadlineExit = consumer.lastExit
        if (!consumer.running && !consumer.restartPending && deadlineExit && NETWORK_EXIT_TAIL_RE.test(deadlineExit.tail)) {
          const delay = Math.min(preflightBackoffMs, CONNECT_RETRY_BACKOFF_MAX_MS)
          preflightBackoffMs = Math.min(preflightBackoffMs * 2, CONNECT_RETRY_BACKOFF_MAX_MS)
          console.error(`[feishu-driver] readiness deadline hit on a network-shaped exit; re-arming the readiness window in ${delay}ms`)
          await sleep(session, delay)
          if (session.finished) return
          readinessDeadlineAt = (this.options.now?.() ?? Date.now()) + readinessTimeoutMs
          continue
        }
        await failMessaging('messaging consumer never reached readiness within the deadline')
        return
      }
      if (consumer.revoked) {
        await failMessaging('messaging consumer reported a revoked authorization during startup')
        return
      }
      // POO-576 U3 (FROOT-06 mechanics): the event bus daemon can never
      // start on this machine — fail fast with the tool bucket, no restart
      // spins, no dead wait for the readiness deadline.
      const lastExit = consumer.lastExit
      if (lastExit?.kind === 'permanent') {
        await failMessaging('messaging consumer exited permanently (event bus daemon failed to start)', 'tool_error')
        return
      }
      if (!consumer.running && lastExit && lastExit.kind !== 'revoked' && !NETWORK_EXIT_TAIL_RE.test(lastExit.tail)) {
        notReadyExitRounds += 1
        if (notReadyExitRounds >= CONSECUTIVE_NOT_READY_EXIT_ROUNDS) {
          await failMessaging('messaging consumer keeps exiting without reaching readiness', 'tool_error')
          return
        }
      } else {
        // An alive process (or a network-shaped exit) breaks the streak.
        notReadyExitRounds = 0
      }
      // PRIMARY: the CLI's documented stderr `[event] ready event_key=…`
      // line — second-level readiness without an `event status` roundtrip.
      const consumers = consumerReadySignaled
        ? 1
        : await (async () => {
            // FALLBACK: the status poll (for CLIs that never print the line).
            const statusProbe = await this.runCliIn(home, ['event', 'status', '--current', '--json'], session)
            if (session.finished) return null
            return parseEventStatusConsumers(`${statusProbe.stdout}\n${statusProbe.stderr}`)
          })()
      if (consumers !== null && consumers >= 1) {
        const ownerIds = await resolveOwnerIds()
        if (session.finished) return
        onChannelState('ready')
        // Ownership transfer: ONLY when the host declares a consumer owner
        // (the U7 orchestrator). Without the hook the consumer keeps its
        // auto-stop on session finish (the legacy/e2e behavior — a host
        // that ignores the hand-off must never leak a live channel).
        if (hooks.onChannelConsumer) {
          consumerTransferred = true
          session.consumerTransferred = true
          stopListener()
          try {
            // POO-576 U3: the home plan travels WITH the consumer — the
            // orchestrator now owns the alias entry's refresh and disposal.
            hooks.onChannelConsumer(consumer, plan)
          } catch {
            // A broken hand-off must not fail the connect itself.
          }
        }
        session.finish({
          outcome: 'connected',
          durationMs: (this.options.now?.() ?? Date.now()) - flowStartedAt,
          ...(ownerIds.length > 0 ? { owner: { ids: ownerIds, source: 'connect_identity' as const } } : {}),
          channel: { state: 'ready' },
        })
        return
      }
      // Health sanity while waiting: an authorization pulled mid-stage is a
      // revoked outcome, not a readiness retry.
      const health = await probeChannelAuthorization({ cliPath, home, env: this.cliEnv(session) })
      if (session.finished) return
      if (health === 'unauthorized') {
        await failMessaging('authorization was revoked while the message channel was starting')
        return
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
      return parseAuthStatusAuthorized(`${result.stdout}\n${result.stderr}`)
    } catch {
      return false
    }
  }

  /** One-shot CLI run against the scope's isolated home. */
  private async runCli(
    accountId: string,
    productSpaceId: string,
    args: string[],
  ): Promise<{ ok: boolean; stdout: string; stderr: string }> {
    const home = this.instanceHomeDir(accountId, productSpaceId)
    mkdirSync(join(home, '.config'), { recursive: true, mode: 0o700 })
    return this.runCliIn(home, args)
  }

  private runCliIn(
    home: string,
    args: string[],
    session?: FeishuConnectSessionImpl,
  ): Promise<{ ok: boolean; stdout: string; stderr: string }> {
    // POO-576 U3: session runs ride the (refreshed) home plan — the
    // alias link path when the real home is too deep for a bus socket.
    const env = session ? this.cliEnv(session) : instanceCliEnv(home)
    return this.runCliWithEnv(env, args, session)
  }

  /** POO-576 review: the spawn body of runCliIn with an EXPLICIT env. */
  private runCliWithEnv(
    env: NodeJS.ProcessEnv,
    args: string[],
    session?: FeishuConnectSessionImpl,
  ): Promise<{ ok: boolean; stdout: string; stderr: string }> {
    const cliPath = this.resolveCliPath()
    return new Promise((resolve) => {
      let child: ChildProcess
      try {
        child = spawn(cliPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
      } catch {
        resolve({ ok: false, stdout: '', stderr: '' })
        return
      }
      if (session) session.attachTransientChild(child)
      let stdout = ''
      let stderr = ''
      const timer = setTimeout(() => child.kill('SIGKILL'), CLI_RUN_TIMEOUT_MS)
      timer.unref?.()
      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += String(chunk)
        if (stdout.length > 8 * 1024 * 1024) child.kill('SIGKILL')
      })
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += String(chunk)
        if (stderr.length > 8 * 1024 * 1024) child.kill('SIGKILL')
      })
      child.on('error', () => {
        clearTimeout(timer)
        resolve({ ok: false, stdout, stderr })
      })
      child.on('close', (code) => {
        clearTimeout(timer)
        resolve({ ok: code === 0, stdout, stderr })
      })
    })
  }
}

/**
 * The long-running connect session: exactly one terminal outcome, child kills
 * on every exit path (user cancel, deadline, app quit), idempotent cancel().
 */
class FeishuConnectSessionImpl {
  /**
   * POO-576 U3: the lark-cli home plan (real home or temp short entry).
   * Assigned by startConnect immediately after construction, before any
   * spawn runs (hence the definite-assignment assertion).
   */
  larkCliHomePlan!: LarkCliHomePlan
  /**
   * POO-576 U3: set when the message stage hands the live consumer (and the
   * plan's ownership) to the orchestrator — the session finish then leaves
   * the alias entry alive (the orchestrator disposes it at channel stop).
   */
  consumerTransferred = false
  /**
   * POO-576 review (P2): cleared by the message stage when it takes over the
   * entry's teardown — its own finish listener runs `consumer.stop()` and
   * disposes the entry ONLY after the stop completed (the CLI's `event stop`
   * one-shots must never run against a deleted entry).
   */
  disposeHomeOnFinish = true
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

  /**
   * The latest admitted authorization page URL (Today-pattern: a second
   * connect click while the flow is live RE-OPENS this page in the auth
   * window instead of erroring — the user may have closed the window by
   * accident and must never lose a half-finished session to that).
   */
  private _lastVerificationUrl: string | null = null

  noteVerificationUrl(url: string): void {
    this._lastVerificationUrl = url
  }

  get lastVerificationUrl(): string | null {
    return this._lastVerificationUrl
  }

  /**
   * POO-577 U4-B: the flow's own authorization observation (see
   * FeishuConnectorDriver.isSessionAuthorized). Sticky — once the flow has
   * seen an authorized state it can only be undone by the session ending.
   */
  private _authorized = false

  get authorized(): boolean {
    return this._authorized
  }

  noteAuthorized(): void {
    this._authorized = true
  }

  /**
   * POO-577 复审 2, narrowed by 二轮 3: whether the auth window is still
   * needed to complete THIS flow. Defaults FALSE — the identity wait's own
   * signal (poll / L2 exit) is trustworthy, and so is a close during the
   * preflight's own network backoff (the grant already happened). Only the
   * 补开页 re-check (missing_permission) flips it TRUE — a close there is a
   * real user cancel; the preflight's `ok` clears it again.
   */
  private _authWindowNeeded = false

  get authWindowNeeded(): boolean {
    return this._authWindowNeeded
  }

  noteAuthWindowNeeded(): void {
    this._authWindowNeeded = true
  }

  noteAuthWindowNotNeeded(): void {
    this._authWindowNeeded = false
  }

  /** Register the connect-flow child (the one that MUST die with the session). */
  attachStageChild(child: ChildProcess): void {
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
export function instanceCliEnv(home: string): NodeJS.ProcessEnv {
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
  // POO-486 acceptance pin: the REAL `auth status --json` envelope carries no
  // authorized/logged_in booleans at all — the per-identity statuses are the
  // truth. The card flips green only when the USER identity is ready (bot
  // alone cannot read the user's docs), so check the identities block BEFORE
  // the generic status-string scan (whose first hit is bot's 'ready').
  const identities = (parsed as { identities?: { user?: { status?: unknown; available?: unknown } } }).identities
  const userStatus = identities?.user?.status
  if (userStatus === 'ready' || identities?.user?.available === true) return true
  const status = findFirstField(parsed, ['status', 'state'], 0)
  if (typeof status === 'string') {
    return ['authorized', 'authenticated', 'logged_in', 'connected'].includes(status)
  }
  return false
}

/**
 * POO-513 U5: the connecting USER's platform identity from the
 * `auth status --json` envelope. POO-663 U1 (FCONN-03): the REAL lark-cli
 * (≥1.0.98, verified live) answers the CAMEL spellings
 * `identities.user.openId` (+ `userName`) — the snake_case `open_id` /
 * `user_id` from the older documented shape still parse, camelCase wins.
 * Tolerant by contract: an unparsable envelope or missing fields answer
 * undefined fields, never a throw — the row simply carries no owner and the
 * orchestrator backfills at startup (FCONN-06/07 pairing fallback).
 *
 * NO deep search, deliberately: the envelope also carries
 * `identities.bot.openId`, and a scan beyond the `identities.user` block
 * would make the BOT's id the owner.
 */
export function parseAuthStatusOwner(stdout: string): { openId?: string; userId?: string } | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout.trim())
  } catch {
    const start = stdout.indexOf('{')
    const end = stdout.lastIndexOf('}')
    if (start === -1 || end <= start) return null
    try {
      parsed = JSON.parse(stdout.slice(start, end + 1))
    } catch {
      return null
    }
  }
  const identities = (parsed as { identities?: { user?: Record<string, unknown> } }).identities
  const user = identities?.user
  if (!user || typeof user !== 'object') return null
  const readId = (fields: string[]): string | undefined => {
    for (const field of fields) {
      const value = user[field]
      if (typeof value === 'string' && value.trim()) return value.trim()
    }
    return undefined
  }
  const openId = readId(['openId', 'open_id'])
  const userId = readId(['userId', 'user_id'])
  if (!openId && !userId) return null
  return { ...(openId ? { openId } : {}), ...(userId ? { userId } : {}) }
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
