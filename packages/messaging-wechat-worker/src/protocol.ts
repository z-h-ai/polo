/**
 * IPC protocol between the main process (WeChatAdapter) and the
 * wechat worker subprocess.
 *
 * Transport: newline-delimited JSON (NDJSON) over the worker's stdin/stdout.
 * - Main → Worker: one WechatWorkerCommand per line (stdin).
 * - Worker → Main: one WechatWorkerEvent per line (stdout).
 * - Worker stderr is reserved for free-form logs (not parsed).
 *
 * The worker owns the ClawBot/iLink session state (bot token, the
 * getupdates cursor and the per-user reply contexts); the main process
 * only drives lifecycle and relays incoming/outgoing messages.
 *
 * Channel background: this is the OFFICIAL WeChat ClawBot plugin channel
 * (iLink protocol, gateway ilinkai.weixin.qq.com). Login is a QR scan in
 * the user's WeChat app; confirmed pairings return a bot token which this
 * worker exchanges for messages via long-poll. The channel carries ONLY
 * the user↔bot conversation — there is no API for the user's other chats.
 */

// ---------------------------------------------------------------------------
// Credentials
// ---------------------------------------------------------------------------

/**
 * The pairing grant returned when the user confirms the QR scan. The
 * registry persists these into the encrypted credential store; the worker
 * receives them back on resume so it never owns secret persistence.
 */
export interface WechatCredentials {
  botToken: string
  ilinkBotId?: string
  ilinkUserId?: string
  /** iLink API base; confirmed pairings may pin a specific gateway. */
  baseUrl?: string
}

// ---------------------------------------------------------------------------
// Commands (main → worker)
// ---------------------------------------------------------------------------

export type WechatWorkerCommand =
  | WechatStartCommand
  | WechatSendTextCommand
  | WechatSendTypingCommand
  | WechatShutdownCommand

export interface WechatStartCommand {
  type: 'start'
  /**
   * Credentials saved from a previous confirmed pairing. When present the
   * worker skips the QR flow and enters the getupdates long-poll directly;
   * when absent the worker starts the QR pairing flow.
   */
  credentials?: WechatCredentials
  /** Override the ClawBot API base URL (tests point this at a fake server). */
  baseUrl?: string
  /** Directory the worker persists its getupdates cursor into (best-effort). */
  authStateDir?: string
}

export interface WechatSendTextCommand {
  type: 'send_text'
  id: string
  /** The peer user id (`xxx@im.wechat`) replying to. */
  channelId: string
  text: string
}

export interface WechatSendTypingCommand {
  type: 'send_typing'
  /** The peer user id (`xxx@im.wechat`) to show typing to. */
  channelId: string
}

export interface WechatShutdownCommand {
  type: 'shutdown'
}

// ---------------------------------------------------------------------------
// Events (worker → main)
// ---------------------------------------------------------------------------

export type WechatWorkerEvent =
  | WechatReadyEvent
  | WechatQrEvent
  | WechatQrStatusEvent
  | WechatConnectedEvent
  | WechatDisconnectedEvent
  | WechatIncomingEvent
  | WechatSendResultEvent
  | WechatErrorEvent
  | WechatUnavailableEvent

export interface WechatReadyEvent {
  type: 'ready'
  /** ISO timestamp the worker bundle was produced. Informational. */
  buildId?: string
  /** Short git SHA (or `unknown`/`dev-unbundled`) the bundle was built from. */
  gitSha?: string
}

export interface WechatQrEvent {
  type: 'qr'
  /**
   * The QR image URL the official API returns ("可直接用于前端显示").
   * The host may render it directly in an <img>.
   */
  qrcodeUrl: string
  /**
   * The raw QR token. When the image URL can't be displayed the host can
   * encode THIS string into a QR code instead.
   */
  qrcode: string
}

/** Values reported by the official status long-poll (spellings as-is). */
export type WechatQrPollStatus = 'wait' | 'scaned' | 'confirmed' | 'expired'

export interface WechatQrStatusEvent {
  type: 'qr_status'
  status: WechatQrPollStatus
}

export interface WechatConnectedEvent {
  type: 'connected'
  /**
   * The pairing grant — freshly confirmed on the QR path, or the same
   * credentials echoed back on the resume path. The adapter forwards this
   * to the registry which persists it (idempotent on resume).
   */
  credentials: WechatCredentials
}

export interface WechatDisconnectedEvent {
  type: 'disconnected'
  /**
   * `true` when the worker keeps retrying on its own (transient network);
   * the session may come back. `false` = the binding is broken (auth
   * rejected) and the user must scan a fresh QR to reconnect.
   */
  retriable: boolean
  reason?: string
}

export interface WechatIncomingEvent {
  type: 'incoming'
  /** Peer user id (`xxx@im.wechat`) — use as the reply channelId. */
  channelId: string
  messageId: string
  senderId: string
  senderName?: string
  text: string
  /** Unix ms. Server create_time (sec) when present, else receipt time. */
  timestamp: number
  /**
   * POO-513 U4 (FCHAT-07): the quoted message id when the user replied by
   * quoting one of the bot's messages (`item_list[].ref_msg.message_item
   * .msg_id`). Absent when the message carries no quote — the adapter maps
   * it to `IncomingMessage.replyToMessageId` for the gateway's quote-reply
   * routing.
   */
  refMessageId?: string
  /**
   * POO-516 修复轮（P1-8）: the quoted message's TEXT (ref_msg's content) —
   * the adapter maps it to `IncomingMessage.quotedText` for the gateway's
   * quotedText prefix lookup (the id-only seam missed the WeCom-style
   * prefix resolution).
   */
  refMessageText?: string
}

export interface WechatSendResultEvent {
  type: 'send_result'
  /** Correlates with WechatSendTextCommand `id`. */
  id: string
  ok: boolean
  messageId?: string
  error?: string
}

export interface WechatErrorEvent {
  type: 'error'
  /** Non-fatal — the worker is still running. */
  message: string
}

export interface WechatUnavailableEvent {
  type: 'unavailable'
  /**
   * Fatal error — worker can't proceed (either startup or post-connect).
   *
   * `reason`:
   * - `qr_exhausted` — the QR expired and kept expiring; user never scanned
   * - `auth`         — the saved/confirmed bot_token was rejected
   * - `network`      — repeated network failures hit the retry cap
   * - `unknown`      — check `message`
   */
  reason: 'qr_exhausted' | 'auth' | 'network' | 'unknown'
  message: string
}

// ---------------------------------------------------------------------------
// NDJSON helpers
// ---------------------------------------------------------------------------

export function encodeMessage(msg: WechatWorkerCommand | WechatWorkerEvent): string {
  return JSON.stringify(msg) + '\n'
}

/**
 * Parse a newline-delimited JSON stream incrementally. Returns parsed
 * messages and the residual unparsed tail for the next chunk.
 */
export function parseFrames<T>(buffer: string): { messages: T[]; rest: string } {
  const messages: T[] = []
  let rest = buffer
  while (true) {
    const nl = rest.indexOf('\n')
    if (nl === -1) break
    const line = rest.slice(0, nl).trim()
    rest = rest.slice(nl + 1)
    if (!line) continue
    try {
      messages.push(JSON.parse(line) as T)
    } catch {
      // Skip malformed lines — be defensive so a single bad line doesn't
      // kill the stream.
    }
  }
  return { messages, rest }
}
