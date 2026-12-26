/**
 * POO-486 U3 — the WeCom (企业微信) smart-robot connector driver (main only).
 *
 * 连接 = 智能机器人自助通道 (official docs path/101463 + doc_id 21677): the
 * member creates an API-mode robot in the WeCom client (long-connection mode)
 * and pastes its BotID + Secret into Polo. The driver opens the official
 * WebSocket long connection `wss://openws.work.weixin.qq.com` and completes
 * the documented subscribe handshake:
 *
 *   → { cmd: "aibot_subscribe", headers: { req_id }, body: { bot_id, secret } }
 *   ← { headers: { req_id: "aibot_subscribe…" }, errcode: 0, errmsg: "ok" }
 *
 * errcode 0 = authenticated (card green, 30s heartbeat); errcode ≠ 0 = the
 * credentials were refused (auth_failed). Exactly ONE live connection per
 * robot exists platform-wide — a second client kicks the first (the server
 * then closes ours; see the bounded reconnect below).
 *
 * Lifecycle四件套 (the U2 discipline): ONE live session per instance
 * (发起白名单), a bounded auto-reconnect (3 tries × 5s) for transient drops,
 * cancel/kill on every exit path, and disconnect = socket closed + the
 * instance's stored credentials deleted (scorched earth).
 *
 * 文档读取 = the robot's OFFICIAL MCP document interface (docs path/101468):
 * after the member authorizes「文档」for the robot (7-day validity), the
 * client exposes a streamableHTTP MCP endpoint; the driver talks plain
 * JSON-RPC to it (tools/list + tools/call). The official toolset today is
 * WRITE-side (create_doc / edit_doc_content / smartsheet_*); reading company
 * docs needs an admin-configured app — the data plane says that boundary in
 * plain words instead of inventing an interface.
 *
 * Tests inject `socketFactory` / `httpFetch` doubles; NOTHING here touches
 * the real network in tests.
 */

import WebSocket from 'ws'
import { connectorInstanceKey } from '@polo-ai/shared/connectors'

/**
 * Minimal transport shape for the ai/qc pairing HTTP calls — deliberately
 * NOT `typeof fetch` (runtime hosts with extended fetch types must satisfy).
 */
export type WecomFetchLike = (input: string, init?: RequestInit) => Promise<Response>

/** The stored credential payload for one WeCom robot instance (encrypted at rest). */
export interface WecomCredentials {
  botId: string
  secret: string
  /** Optional: the robot's official doc MCP streamableHTTP URL (7-day auth). */
  docMcpUrl?: string
}

/**
 * Parse the stored credential payload (a JSON blob in the credential store).
 * Garbage / missing fields answer null — the callers fail closed.
 */
export function parseWecomCredentialValue(value: string): WecomCredentials | null {
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>
    if (typeof parsed['botId'] !== 'string' || !parsed['botId'].trim()) return null
    if (typeof parsed['secret'] !== 'string' || !parsed['secret'].trim()) return null
    return {
      botId: parsed['botId'],
      secret: parsed['secret'],
      ...(typeof parsed['docMcpUrl'] === 'string' && parsed['docMcpUrl'].trim()
        ? { docMcpUrl: parsed['docMcpUrl'] }
        : {}),
    }
  } catch {
    return null
  }
}

export type WecomConnectFailure =
  | 'user_cancelled'
  | 'timeout'
  | 'auth_failed'
  | 'network_error'

export type WecomConnectOutcome =
  | { outcome: 'connected'; durationMs: number }
  | { outcome: 'cancelled'; reason: Extract<WecomConnectFailure, 'user_cancelled'>; durationMs: number }
  | { outcome: 'failed'; reason: Exclude<WecomConnectFailure, 'user_cancelled'>; message?: string; durationMs: number }

export interface WecomConnectHooks {
  /** Fired after authentication succeeded (the card flips green on this). */
  onAuthenticated?: () => void
  /** Fired when a previously-authenticated connection drops for good. */
  onDisconnected?: (reason: string) => void
}

// ---------------------------------------------------------------------------
// QR pairing — the official「扫码接入智能机器人」open channel
// ---------------------------------------------------------------------------

/** The anonymous session-mint endpoint (official wecom-cli contract). */
export const WECOM_QR_GENERATE_URL =
  'https://work.weixin.qq.com/ai/qc/generate?source=wecom_cli_external&plat=1'
/** The wizard page shown in the Polo auth window (the page renders its own QR). */
export const wecomQrWizardPageUrl = (scode: string): string =>
  `https://work.weixin.qq.com/ai/qc/gen?source=wecom_cli_external&scode=${encodeURIComponent(scode)}`
/** The poll endpoint the CLI long-cycles while the user pairs on their phone. */
export const wecomQrQueryUrl = (scode: string): string =>
  `https://work.weixin.qq.com/ai/qc/query_result?scode=${encodeURIComponent(scode)}`

/** Poll cadence + overall window (the bundled CLI uses the same shape). */
export const WECOM_QR_POLL_INTERVAL_MS = 3_000
export const WECOM_QR_WINDOW_MS = 5 * 60_000
/** The wizard/poll HTTP calls are quick request/response. */
export const WECOM_QR_HTTP_TIMEOUT_MS = 15_000

export interface WecomQrPairingHooks {
  /**
   * Fired once with the wizard page URL — the caller opens it in Polo's
   * own authorization window (the page renders its own QR card).
   */
  onVerificationUrl?: (url: string) => void
}

export type WecomQrPairingOutcome =
  | { outcome: 'connected'; credentials: WecomCredentials; durationMs: number }
  | { outcome: 'cancelled'; durationMs: number }
  | {
      outcome: 'failed'
      reason: 'timeout' | 'network_error'
      message?: string
      durationMs: number
    }

export interface WecomQrPairingSession {
  /** Settles exactly once: credentials (green next) / cancelled / failed. */
  done: Promise<WecomQrPairingOutcome>
  /** Idempotent; stops the poll loop and resolves with 'cancelled'. */
  cancel(): void
}

export interface WecomConnectSession {
  /** Settles exactly once, with the terminal outcome (auth verdict). */
  done: Promise<WecomConnectOutcome>
  /** Idempotent; closes the socket and resolves with 'cancelled'. */
  cancel(): void
}

/** Official long-connection endpoint (docs path/101463). */
export const WECOM_WS_URL = 'wss://openws.work.weixin.qq.com'
/** Handshake command (official aibot-node-sdk WsCmd.SUBSCRIBE). */
export const WECOM_SUBSCRIBE_CMD = 'aibot_subscribe'
/** Heartbeat command + documented 30s cadence. */
export const WECOM_PING_CMD = 'ping'
export const WECOM_HEARTBEAT_INTERVAL_MS = 30_000
/** How long the subscribe handshake may take before the attempt times out. */
export const WECOM_AUTH_TIMEOUT_MS = 15_000
/** Bounded auto-reconnect after a live drop: 3 tries, 5s apart. */
export const WECOM_RECONNECT_ATTEMPTS = 3
export const WECOM_RECONNECT_DELAY_MS = 5_000

/** The minimal socket surface the driver needs (adaptable over `ws` in prod). */
export interface WecomSocket {
  send(data: string): void
  close(): void
  onOpen(cb: () => void): void
  onMessage(cb: (data: string) => void): void
  onError(cb: (error: Error) => void): void
  onClose(cb: (code: number, reason: string) => void): void
}

export type WecomSocketFactory = (url: string) => WecomSocket

export interface WecomDriverOptions {
  socketFactory?: WecomSocketFactory
  /** Endpoint override (tests point this at a local fake server string). */
  wsUrl?: string
  /** One-shot credential handshake gets this long (production: 15s). */
  authTimeoutMs?: number
  heartbeatIntervalMs?: number
  /** Live-drop reconnect delay (production: WECOM_RECONNECT_DELAY_MS). */
  reconnectDelayMs?: number
  /** Injectable HTTP fetch for the ai/qc pairing endpoints (tests). */
  fetchImpl?: WecomFetchLike
  now?: () => number
}

/**
 * A parsed server frame. Message pushes carry `cmd` (aibot_msg_callback /
 * aibot_event_callback); auth/heartbeat responses carry the req_id prefix
 * and errcode. Garbage degrades to null — never an auth verdict.
 */
export interface WecomFrame {
  cmd?: string
  reqId?: string
  errcode?: number
  errmsg?: string
  body?: unknown
}

export function parseWecomFrame(data: string): WecomFrame | null {
  try {
    const parsed = JSON.parse(data.replace(/[\x00-\x08\x0B-\x0D\x0E-\x1F]/g, '')) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object') return null
    const headers = parsed['headers']
    const headerRecord = headers && typeof headers === 'object' ? headers as Record<string, unknown> : undefined
    return {
      cmd: typeof parsed['cmd'] === 'string' ? parsed['cmd'] : undefined,
      reqId: typeof headerRecord?.['req_id'] === 'string' ? headerRecord['req_id'] : undefined,
      errcode: typeof parsed['errcode'] === 'number' ? parsed['errcode'] : undefined,
      errmsg: typeof parsed['errmsg'] === 'string' ? parsed['errmsg'] : undefined,
      body: parsed['body'],
    }
  } catch {
    return null
  }
}

/** The subscribe auth frame (official shape; req_id prefixed with the cmd). */
export function buildWecomAuthFrame(reqId: string, credentials: WecomCredentials): string {
  return JSON.stringify({
    cmd: WECOM_SUBSCRIBE_CMD,
    headers: { req_id: reqId },
    body: { bot_id: credentials.botId, secret: credentials.secret },
  })
}

/** The heartbeat frame (official shape; req_id prefixed with the cmd). */
export function buildWecomPingFrame(reqId: string): string {
  return JSON.stringify({
    cmd: WECOM_PING_CMD,
    headers: { req_id: reqId },
  })
}

/**
 * The auth verdict for a response frame: req_id must carry the subscribe
 * prefix (the SDK's discrimination rule); errcode 0 = accepted, anything
 * else (or a missing errcode) = refused.
 */
export function isWecomAuthAccepted(frame: WecomFrame | null): boolean {
  return !!frame
    && !frame.cmd
    && typeof frame.reqId === 'string'
    && frame.reqId.startsWith(WECOM_SUBSCRIBE_CMD)
    && frame.errcode === 0
}

export function isWecomAuthRejected(frame: WecomFrame | null): boolean {
  return !!frame
    && !frame.cmd
    && typeof frame.reqId === 'string'
    && frame.reqId.startsWith(WECOM_SUBSCRIBE_CMD)
    && frame.errcode !== undefined
    && frame.errcode !== 0
}

let wecomReqIdCounter = 0
export function buildWecomReqId(prefix: string): string {
  wecomReqIdCounter += 1
  return `${prefix}_${Date.now()}_${wecomReqIdCounter.toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`
}

export interface WecomVerifyResult {
  ok: boolean
  reason?: WecomConnectFailure
  message?: string
}

export class WecomConnectorDriver {
  /** Internal — shared with the session impl (socket/heartbeat options). */
  readonly options: WecomDriverOptions
  /** 发起白名单: at most ONE live session per instance. */
  private readonly activeSessions = new Map<string, WecomConnectSessionImpl>()

  constructor(options: WecomDriverOptions = {}) {
    this.options = options
  }

  /** Internal — the session impl opens its sockets through it. */
  readonly socketFactory = (): WecomSocketFactory => {
    if (this.options.socketFactory) return this.options.socketFactory
    return (url) => {
      const ws = new WebSocket(url)
      return {
        send: (data) => ws.send(data),
        close: () => ws.close(),
        onOpen: (cb) => ws.once('open', () => cb()),
        onMessage: (cb) => ws.on('message', (data) => cb(String(data))),
        onError: (cb) => ws.on('error', (error: Error) => cb(error)),
        onClose: (cb) => ws.on('close', (code, reason) => cb(code, String(reason ?? ''))),
      }
    }
  }

  /**
   * ONE-shot credential check for the modal's Test→Save gate: opens a
   * short-lived socket, completes the subscribe handshake, closes. No state
   * is stored and no session is registered.
   */
  verifyCredentials(credentials: WecomCredentials): Promise<WecomVerifyResult> {
    return this.runHandshake(credentials, this.options.authTimeoutMs ?? WECOM_AUTH_TIMEOUT_MS)
  }

  /**
   * Start the persistent long connection for the scope. Throws
   * CONNECT_SESSION_EXISTS when a session is already live (发起白名单).
   * The `done` promise settles with the AUTH verdict (connected = green
   * card); later drops surface via hooks.onDisconnected after the bounded
   * reconnect gives up.
   */
  startConnect(
    accountId: string,
    productSpaceId: string,
    credentials: WecomCredentials,
    hooks: WecomConnectHooks = {},
  ): WecomConnectSession {
    const key = connectorInstanceKey(accountId, productSpaceId, 'wecom')
    if (this.activeSessions.has(key)) throw new Error('CONNECT_SESSION_EXISTS')
    const session = new WecomConnectSessionImpl(
      key,
      credentials,
      hooks,
      this,
      () => this.activeSessions.delete(key),
      true,
    )
    this.activeSessions.set(key, session)
    session.begin()
    return session
  }

  /** True while a live session exists for the scope. */
  hasActiveSession(accountId: string, productSpaceId: string): boolean {
    return this.activeSessions.has(connectorInstanceKey(accountId, productSpaceId, 'wecom'))
  }

  /** Cancel/drop any live session for the scope (no-op when none). */
  cancelActiveSession(accountId: string, productSpaceId: string): void {
    this.activeSessions.get(connectorInstanceKey(accountId, productSpaceId, 'wecom'))?.cancel()
  }

  // -- QR pairing (the official「扫码接入智能机器人」open channel) ------------

  /**
   * The official「扫码接入智能机器人」open channel (the same flow the
   * WeCom-bundled wecom-cli drives and the one Today uses — POO-486 真机
   * redesign): an anonymous GET mints a session code (scode), the Polo
   * window opens the wizard page, the user scans → taps 一键创建 on their
   * phone → whole-capability grant, and the poll hands back the robot's
   * BotID+Secret. NO manual credentials anywhere. Open to third parties by
   * design (`source=wecom_cli_external` is the bundled CLI's own constant;
   * the official page invites AI clients to integrate), no ISV qualification.
   */
  startQrPairing(
    accountId: string,
    productSpaceId: string,
    hooks: WecomQrPairingHooks = {},
  ): WecomQrPairingSession {
    const key = connectorInstanceKey(accountId, productSpaceId, 'wecom')
    const session = new WecomQrPairingSessionImpl(this.options, hooks, () => {
      this.qrSessions.delete(key)
    })
    this.qrSessions.set(key, session)
    session.begin()
    return session
  }

  /** Cancel any live QR pairing session for the scope (no-op when none). */
  cancelQrPairing(accountId: string, productSpaceId: string): void {
    this.qrSessions.get(connectorInstanceKey(accountId, productSpaceId, 'wecom'))?.cancel()
  }

  /** Cancel every live QR pairing session (before-quit; idempotent). */
  cancelAllQrPairings(): void {
    for (const session of this.qrSessions.values()) session.cancel()
    this.qrSessions.clear()
  }

  /** True while a QR pairing session is live for the scope. */
  hasActiveQrPairing(accountId: string, productSpaceId: string): boolean {
    return this.qrSessions.has(connectorInstanceKey(accountId, productSpaceId, 'wecom'))
  }

  /** Internal — QR sessions keyed like the connect sessions they precede. */
  private readonly qrSessions = new Map<string, WecomQrPairingSessionImpl>()

  /**
   * The official doc-MCP surface for the data plane: the robot's authorized
   * document tools (tools/list) and one tool call. Both fail closed with the
   * plain boundary when no MCP endpoint is configured.
   */
  async listDocTools(credentials: WecomCredentials): Promise<Array<{ name: string; description?: string }>> {
    if (!credentials.docMcpUrl) throw new Error('WECOM_DOC_MCP_NOT_CONFIGURED')
    const result = await mcpToolsList(credentials.docMcpUrl, this.options.now ?? Date.now)
    return result.tools.map(tool => ({
      name: tool.name,
      ...(tool.description ? { description: tool.description } : {}),
    }))
  }

  async callDocTool(
    credentials: WecomCredentials,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    if (!credentials.docMcpUrl) throw new Error('WECOM_DOC_MCP_NOT_CONFIGURED')
    const result = await mcpToolsCall(credentials.docMcpUrl, toolName, args, this.options.now ?? Date.now)
    if (result.isError) throw new Error('WECOM_DOC_TOOL_FAILED')
    return result.content
  }

  // ------------------------------------------------------------------
  // Shared handshake core
  // ------------------------------------------------------------------

  private async runHandshake(credentials: WecomCredentials, authTimeoutMs: number): Promise<WecomVerifyResult> {
    let socket: WecomSocket | null = null
    try {
      socket = this.socketFactory()(this.options.wsUrl ?? WECOM_WS_URL)
    } catch (error) {
      return { ok: false, reason: 'network_error', message: error instanceof Error ? error.message : String(error) }
    }
    return await new Promise<WecomVerifyResult>((resolve) => {
      let settled = false
      let authReqId: string | null = null
      const finish = (result: WecomVerifyResult) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        try {
          socket?.close()
        } catch {
          // Already gone.
        }
        resolve(result)
      }
      const timer = setTimeout(() => finish({ ok: false, reason: 'timeout' }), authTimeoutMs)
      timer.unref?.()
      socket.onOpen(() => {
        authReqId = buildWecomReqId(WECOM_SUBSCRIBE_CMD)
        try {
          socket?.send(buildWecomAuthFrame(authReqId, credentials))
        } catch (error) {
          finish({ ok: false, reason: 'network_error', message: error instanceof Error ? error.message : String(error) })
        }
      })
      socket.onMessage((data) => {
        const frame = parseWecomFrame(data)
        if (isWecomAuthAccepted(frame)) {
          finish({ ok: true })
          return
        }
        if (isWecomAuthRejected(frame)) {
          finish({ ok: false, reason: 'auth_failed', message: frame?.errmsg })
        }
      })
      socket.onError((error) => {
        finish({ ok: false, reason: 'network_error', message: error.message })
      })
      socket.onClose(() => {
        finish({ ok: false, reason: authReqId ? 'auth_failed' : 'network_error' })
      })
    })
  }
}

/**
 * The persistent session: exactly one auth verdict, bounded reconnect after
 * a live drop, heartbeat while connected, kill on every exit path.
 */
class WecomConnectSessionImpl {
  private socket: WecomSocket | null = null
  private _finished = false
  private connectedOnce = false
  private reconnectAttempts = 0
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private authTimer: ReturnType<typeof setTimeout> | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private finishListeners: Array<() => void> = []
  private readonly cleanup: () => void
  private readonly parent: WecomConnectorDriver
  readonly done: Promise<WecomConnectOutcome>

  constructor(
    private readonly instanceKey: string,
    private readonly credentials: WecomCredentials,
    private readonly hooks: WecomConnectHooks,
    parent: WecomConnectorDriver,
    cleanup: () => void,
    /** Persistent sessions reconnect; verify one-shots never do. */
    private readonly persistent: boolean,
  ) {
    this.parent = parent
    this.cleanup = cleanup
    let settle: (outcome: WecomConnectOutcome) => void = () => {}
    this.done = new Promise<WecomConnectOutcome>((resolve) => {
      settle = resolve
    })
    this.settle = settle
  }

  private settle: (outcome: WecomConnectOutcome) => void

  get finished(): boolean {
    return this._finished
  }

  begin(): void {
    void this.openAndAuthenticate(false)
  }

  /**
   * Open + subscribe handshake. The FIRST connection's pre-auth failures
   * settle the session (the verdict must come out); a RECONNECT attempt's
   * transient failure (timeout / transport trouble) counts against the
   * bounded reconnect budget instead — an auth REJECTION however is final
   * (the credentials themselves were refused).
   */
  private async openAndAuthenticate(reconnectAttempt: boolean): Promise<void> {
    const startedAt = this.parent.options.now?.() ?? Date.now()
    const settleFailed = (reason: 'timeout' | 'network_error', message?: string): void => {
      if (reconnectAttempt && this.connectedOnce) {
        this.scheduleReconnect()
        return
      }
      this.finish({
        outcome: 'failed',
        reason,
        ...(message ? { message } : {}),
        durationMs: (this.parent.options.now?.() ?? Date.now()) - startedAt,
      })
    }
    let socket: WecomSocket
    try {
      socket = this.parent.socketFactory()(this.parent.options.wsUrl ?? WECOM_WS_URL)
    } catch (error) {
      settleFailed('network_error', error instanceof Error ? error.message : String(error))
      return
    }
    this.socket = socket

    let settledAuth = false
    let authReqId: string | null = null

    const clearAuthTimer = () => {
      if (this.authTimer) {
        clearTimeout(this.authTimer)
        this.authTimer = null
      }
    }

    socket.onOpen(() => {
      if (this._finished) return
      authReqId = buildWecomReqId(WECOM_SUBSCRIBE_CMD)
      try {
        socket.send(buildWecomAuthFrame(authReqId, this.credentials))
      } catch {
        // The close handler reports the drop.
      }
      // Handshake budget: no auth answer within the window = timeout.
      clearAuthTimer()
      this.authTimer = setTimeout(() => {
        if (this._finished || settledAuth) return
        settledAuth = true
        settleFailed('timeout')
      }, this.parent.options.authTimeoutMs ?? WECOM_AUTH_TIMEOUT_MS)
      this.authTimer.unref?.()
    })

    socket.onMessage((data) => {
      if (this._finished || settledAuth) return
      const frame = parseWecomFrame(data)
      if (isWecomAuthAccepted(frame)) {
        settledAuth = true
        clearAuthTimer()
        this.connectedOnce = true
        this.reconnectAttempts = 0
        this.startHeartbeat()
        try {
          this.hooks.onAuthenticated?.()
        } catch {
          // A broken hook must not fail the session.
        }
        this.settle({ outcome: 'connected', durationMs: (this.parent.options.now?.() ?? Date.now()) - startedAt })
        return
      }
      if (isWecomAuthRejected(frame)) {
        settledAuth = true
        clearAuthTimer()
        this.finish({
          outcome: 'failed',
          reason: 'auth_failed',
          ...(frame?.errmsg ? { message: frame.errmsg } : {}),
          durationMs: (this.parent.options.now?.() ?? Date.now()) - startedAt,
        })
      }
    })

    socket.onError((error) => {
      clearAuthTimer()
      if (!settledAuth && !this._finished) {
        settledAuth = true
        settleFailed('network_error', error.message)
        return
      }
      // Post-connect errors surface through onClose's reconnect path.
    })

    socket.onClose(() => {
      clearAuthTimer()
      this.stopHeartbeat()
      if (this._finished) return
      if (!settledAuth) {
        settledAuth = true
        settleFailed('network_error')
        return
      }
      // A LIVE connection dropped. The robot allows one connection platform
      // wide — another client may have taken it. Bounded reconnect before
      // telling the handler the session is gone for good.
      this.scheduleReconnect()
    })
  }

  private scheduleReconnect(): void {
    if (this._finished || !this.persistent || !this.connectedOnce) return
    if (this.reconnectAttempts >= WECOM_RECONNECT_ATTEMPTS) {
      try {
        this.hooks.onDisconnected?.('reconnect exhausted')
      } catch {
        // A broken hook must not fail the teardown.
      }
      this.finishSessionQuietly()
      return
    }
    this.reconnectAttempts += 1
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (this._finished) return
      void this.openAndAuthenticate(true)
    }, this.parent.options.reconnectDelayMs ?? WECOM_RECONNECT_DELAY_MS)
    this.reconnectTimer.unref?.()
  }

  private finishSessionQuietly(): void {
    // The verdict already went out (connected); just release the whitelist
    // slot and the socket.
    this._finished = true
    this.killSocket()
    for (const listener of this.finishListeners) {
      try {
        listener()
      } catch {
        // Internal bookkeeping — never rethrow.
      }
    }
    this.finishListeners = []
    this.cleanup()
  }

  private startHeartbeat(): void {
    this.stopHeartbeat()
    this.heartbeatTimer = setInterval(() => {
      try {
        this.socket?.send(buildWecomPingFrame(buildWecomReqId(WECOM_PING_CMD)))
      } catch {
        // The close handler reports the drop.
      }
    }, this.parent.options.heartbeatIntervalMs ?? WECOM_HEARTBEAT_INTERVAL_MS)
    this.heartbeatTimer.unref?.()
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
  }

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

  finish(outcome: WecomConnectOutcome): void {
    if (this._finished) return
    this._finished = true
    this.stopHeartbeat()
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.killSocket()
    for (const listener of this.finishListeners) {
      try {
        listener()
      } catch {
        // Internal bookkeeping — never rethrow.
      }
    }
    this.finishListeners = []
    this.cleanup()
    this.settle(outcome)
  }

  cancel(): void {
    this.finish({ outcome: 'cancelled', reason: 'user_cancelled', durationMs: 0 })
  }

  private killSocket(): void {
    const socket = this.socket
    this.socket = null
    if (!socket) return
    try {
      socket.close()
    } catch {
      // Already gone.
    }
  }
}

// ---------------------------------------------------------------------------
// QR pairing session impl — the official「扫码接入智能机器人」open channel
// ---------------------------------------------------------------------------

interface WecomQrGenerateResponse {
  data?: { scode?: string; auth_url?: string }
  errcode?: number
  errmsg?: string
}

interface WecomQrQueryResponse {
  data?: {
    status?: string
    bot_info?: { botid?: string; secret?: string }
    errmsg?: string
  }
}

class WecomQrPairingSessionImpl {
  private _finished = false
  private settle: (outcome: WecomQrPairingOutcome) => void = () => {}
  readonly done: Promise<WecomQrPairingOutcome>
  /** Abort handle for the in-flight HTTP call (poll tick or generate). */
  private aborter: AbortController | null = null

  constructor(
    private readonly options: WecomDriverOptions,
    private readonly hooks: WecomQrPairingHooks,
    private readonly cleanup: () => void,
  ) {
    this.done = new Promise<WecomQrPairingOutcome>((resolve) => {
      this.settle = resolve
    })
  }

  get finished(): boolean {
    return this._finished
  }

  begin(): void {
    void this.run()
  }

  cancel(): void {
    this.finish({ outcome: 'cancelled', durationMs: 0 })
  }

  private finish(outcome: WecomQrPairingOutcome): void {
    if (this._finished) return
    this._finished = true
    this.aborter?.abort()
    try {
      this.cleanup()
    } catch {
      // Bookkeeping — never rethrow.
    }
    this.settle(outcome)
  }

  private duration(startedAt: number): number {
    return (this.options.now?.() ?? Date.now()) - startedAt
  }

  private async run(): Promise<void> {
    const startedAt = this.options.now?.() ?? Date.now()
    const fetchImpl = this.options.fetchImpl ?? ((input: string, init?: RequestInit) => fetch(input, init))

    // Step 1 — mint the session (anonymous; the bundled CLI does exactly
    // this with no credential headers).
    let scode: string
    try {
      scode = await this.generateScode(fetchImpl)
    } catch (err) {
      this.finish({
        outcome: 'failed',
        reason: 'network_error',
        message: err instanceof Error ? err.message : String(err),
        durationMs: this.duration(startedAt),
      })
      return
    }
    if (this._finished) return

    // Step 2 — open the wizard page in the caller's auth window. The page
    // renders its own QR card (the same surface Today shows).
    try {
      this.hooks.onVerificationUrl?.(wecomQrWizardPageUrl(scode))
    } catch {
      // A broken window hook must not fail the pairing itself.
    }

    // Step 3 — poll until the phone-side create+grant completes (or the
    // window lapses). The bundled CLI uses a 3s cadence and a 5-minute cap.
    const deadline = startedAt + WECOM_QR_WINDOW_MS
    while (!this._finished && (this.options.now?.() ?? Date.now()) < deadline) {
      let credentials: WecomCredentials | null = null
      try {
        credentials = await this.pollOnce(scode, fetchImpl)
      } catch (err) {
        // A single poll tick failing (network hiccup) is wait-and-retry;
        // only the deadline or cancel ends the session here.
        if (this._finished) return
        await sleepQr(WECOM_QR_POLL_INTERVAL_MS)
        continue
      }
      if (this._finished) return
      if (credentials) {
        this.finish({ outcome: 'connected', credentials, durationMs: this.duration(startedAt) })
        return
      }
      await sleepQr(WECOM_QR_POLL_INTERVAL_MS)
    }
    if (!this._finished) {
      this.finish({
        outcome: 'failed',
        reason: 'timeout',
        message: 'qr pairing window lapsed without a completed grant',
        durationMs: this.duration(startedAt),
      })
    }
  }

  private async generateScode(fetchImpl: WecomFetchLike): Promise<string> {
    const controller = new AbortController()
    this.aborter = controller
    const timer = setTimeout(() => controller.abort(), WECOM_QR_HTTP_TIMEOUT_MS)
    try {
      const res = await fetchImpl(WECOM_QR_GENERATE_URL, { signal: controller.signal })
      const text = await res.text()
      if (!res.ok) {
        throw new Error(`ai/qc/generate ${res.status}: ${text.slice(0, 150)}`)
      }
      const parsed = JSON.parse(text) as WecomQrGenerateResponse
      const scode = parsed.data?.scode
      if (typeof scode !== 'string' || !scode.trim()) {
        throw new Error(`ai/qc/generate returned no scode: ${text.slice(0, 150)}`)
      }
      return scode
    } finally {
      clearTimeout(timer)
      if (this.aborter === controller) this.aborter = null
    }
  }

  /**
   * One poll tick. Returns credentials on success; null means "keep
   * waiting" (waiting/scanned/unknown statuses, transient HTTP failures).
   */
  private async pollOnce(scode: string, fetchImpl: WecomFetchLike): Promise<WecomCredentials | null> {
    const controller = new AbortController()
    this.aborter = controller
    const timer = setTimeout(() => controller.abort(), WECOM_QR_HTTP_TIMEOUT_MS)
    try {
      const res = await fetchImpl(wecomQrQueryUrl(scode), { signal: controller.signal })
      const text = await res.text()
      if (!res.ok) return null
      const parsed = JSON.parse(text) as WecomQrQueryResponse
      const status = parsed.data?.status
      const botid = parsed.data?.bot_info?.botid
      const secret = parsed.data?.bot_info?.secret
      if (status === 'success' && typeof botid === 'string' && botid.trim() && typeof secret === 'string' && secret.trim()) {
        return { botId: botid, secret }
      }
      return null
    } finally {
      clearTimeout(timer)
      if (this.aborter === controller) this.aborter = null
    }
  }
}

async function sleepQr(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

// ---------------------------------------------------------------------------
// The official doc-MCP client (streamableHTTP, plain JSON-RPC)
// ---------------------------------------------------------------------------

const MCP_PROTOCOL_VERSION = '2025-03-26'
const MCP_REQUEST_TIMEOUT_MS = 20_000
const MCP_MAX_RESPONSE_BYTES = 512 * 1024

export interface McpToolDescriptor {
  name: string
  description?: string
}

export interface McpToolsListResult {
  tools: McpToolDescriptor[]
}

export interface McpToolsCallResult {
  isError: boolean
  content: unknown
}

export type McpHttpFetch = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{
  ok: boolean
  status: number
  contentType: string
  text: string
}>

/** Test seam: the fetch double the MCP client uses (default: global fetch). */
let mcpHttpFetchImpl: McpHttpFetch | null = null
export function setMcpHttpFetchForTests(impl: McpHttpFetch | null): void {
  mcpHttpFetchImpl = impl
}

/** Adapt the global fetch to the driver's plain shape (status/ct/text only). */
async function defaultMcpHttpFetch(
  url: string,
  init: { method: string; headers: Record<string, string>; body: string },
): Promise<{ ok: boolean; status: number; contentType: string; text: string }> {
  const response = await fetch(url, {
    method: init.method,
    headers: init.headers,
    body: init.body,
  })
  return {
    ok: response.ok,
    status: response.status,
    contentType: response.headers.get('content-type') ?? '',
    text: await response.text(),
  }
}

async function mcpPost(
  endpoint: string,
  method: string,
  params: Record<string, unknown> | undefined,
  notification: boolean,
): Promise<{ ok: boolean; status: number; json: unknown; error?: string }> {
  const impl = mcpHttpFetchImpl ?? defaultMcpHttpFetch
  if (!impl) return { ok: false, status: 0, json: null, error: 'fetch unavailable' }
  const body: Record<string, unknown> = { jsonrpc: '2.0', method, ...(params ? { params } : {}) }
  if (!notification) body.id = nextMcpRequestId()
  let response: { ok: boolean; status: number; contentType: string; text: string }
  try {
    response = await Promise.race([
      impl(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'MCP-Protocol-Version': MCP_PROTOCOL_VERSION,
        },
        body: JSON.stringify(body),
      }),
      new Promise<never>((_, reject) => {
        const timer = setTimeout(() => reject(new Error('timeout')), MCP_REQUEST_TIMEOUT_MS)
        timer.unref?.()
      }),
    ])
  } catch (error) {
    return { ok: false, status: 0, json: null, error: error instanceof Error ? error.message : String(error) }
  }
  let text = response.text ?? ''
  if (text.length > MCP_MAX_RESPONSE_BYTES) text = text.slice(0, MCP_MAX_RESPONSE_BYTES)
  // StreamableHTTP may answer application/json directly or as an SSE stream
  // with `data:` lines — the first parsable JSON payload wins either way.
  const json = extractFirstJson(text, response.contentType)
  if (!response.ok) {
    return { ok: false, status: response.status, json, error: `HTTP ${response.status}` }
  }
  return { ok: true, status: response.status, json }
}

function extractFirstJson(text: string, contentType: string): unknown {
  if (contentType.includes('text/event-stream')) {
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed.startsWith('data:')) continue
      const payload = trimmed.slice(5).trim()
      if (!payload || payload === '[DONE]') continue
      try {
        return JSON.parse(payload)
      } catch {
        // Keep scanning the stream.
      }
    }
    return null
  }
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

let mcpRequestIdCounter = 0
function nextMcpRequestId(): number {
  mcpRequestIdCounter += 1
  return mcpRequestIdCounter
}

interface JsonRpcEnvelope {
  result?: unknown
  error?: { code?: number; message?: string }
}

function rpcPayload(method: string, params?: Record<string, unknown>): Record<string, unknown> {
  return { method, ...(params ? { params } : {}) }
}

/** `initialize` + `tools/list` against the robot's official doc MCP endpoint. */
export async function mcpToolsList(endpoint: string, _now: () => number): Promise<McpToolsListResult> {
  const initResponse = await mcpPost(endpoint, 'initialize', {
    protocolVersion: MCP_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: 'polo-connector-wecom', title: 'Polo', version: '1.0.0' },
  }, false)
  if (!initResponse.ok) throw new Error('WECOM_DOC_MCP_UNREACHABLE')
  await mcpPost(endpoint, 'notifications/initialized', undefined, true)

  const listResponse = await mcpPost(endpoint, 'tools/list', {}, false)
  if (!listResponse.ok) throw new Error('WECOM_DOC_MCP_UNREACHABLE')
  const envelope = (listResponse.json ?? {}) as JsonRpcEnvelope
  if (envelope.error) throw new Error('WECOM_DOC_MCP_UNREACHABLE')
  const result = (envelope.result ?? {}) as { tools?: unknown }
  const tools = Array.isArray(result.tools) ? result.tools : []
  return {
    tools: tools.flatMap((tool): McpToolDescriptor[] => {
      if (!tool || typeof tool !== 'object') return []
      const record = tool as Record<string, unknown>
      if (typeof record['name'] !== 'string') return []
      return [{
        name: record['name'],
        ...(typeof record['description'] === 'string' ? { description: record['description'] } : {}),
      }]
    }),
  }
}

/** `tools/call` against the robot's official doc MCP endpoint. */
export async function mcpToolsCall(
  endpoint: string,
  toolName: string,
  args: Record<string, unknown>,
  _now: () => number,
): Promise<McpToolsCallResult> {
  const callResponse = await mcpPost(endpoint, 'tools/call', { name: toolName, arguments: args }, false)
  if (!callResponse.ok) throw new Error('WECOM_DOC_MCP_UNREACHABLE')
  const envelope = (callResponse.json ?? {}) as JsonRpcEnvelope
  if (envelope.error) return { isError: true, content: envelope.error.message ?? null }
  const result = (envelope.result ?? {}) as { isError?: boolean; content?: unknown }
  return { isError: result.isError === true, content: result.content ?? null }
}
