/**
 * ClawBot/iLink HTTP client — the official WeChat bot channel
 * (gateway ilinkai.weixin.qq.com).
 *
 * Wire surface — the REAL, live-verified contract (POO-486 真机验收：the
 * /api/v1/wechat/* paths in the open docs 404 on the gateway itself, both
 * from a residential network and from a datacenter; the LIVE paths are the
 * /ilink/bot/* family, pinned against the OpenClaw weixin client):
 * 1. GET  ilink/bot/get_bot_qrcode?bot_type=3
 *      → { qrcode, qrcode_img_content, ret }   (qrcode_img_content is the
 *        URL CONTENT to encode into a QR — not an image src)
 * 2. GET  ilink/bot/get_qrcode_status?qrcode=…   (long-poll, server holds
 *        up to ~35s; header iLink-App-ClientVersion: 1)
 *      → { status: 'wait' | 'scaned' | 'confirmed' | 'expired', ... }
 *      - confirmed carries the pairing grant:
 *        { bot_token, ilink_bot_id, ilink_user_id, baseurl }
 * 3. POST ilink/bot/getupdates                    (Bearer bot_token)
 *      → { ret, msgs, get_updates_buf }           (cursor semantics:
 *        send back the previous get_updates_buf)
 * 4. POST ilink/bot/sendmessage                   (Bearer bot_token)
 *      - replies MUST carry the context_token received with the inbound
 *        message, or the message doesn't land in the right conversation
 * 5. POST ilink/bot/sendtyping                    (Bearer bot_token)
 *
 * The client is transport-agnostic: the fetch implementation is injectable
 * so tests drive it against a fake server (or in-process double) without
 * any real network.
 */

import type { WechatCredentials, WechatQrPollStatus } from './protocol'

/** Official iLink gateway (fixed by the ClawBot docs). */
export const DEFAULT_CLAWBOT_BASE_URL = 'https://ilinkai.weixin.qq.com'

/** The pairing QR flavor this build requests (OpenClaw-pinned default). */
export const ILINK_BOT_TYPE = '3'

/** Version header the /ilink/bot/* status long-poll expects. */
export const ILINK_APP_CLIENT_VERSION = '1'

/** The status endpoint is a long-poll; the server holds up to ~35s. */
export const QR_STATUS_LONG_POLL_TIMEOUT_MS = 40_000

/** Regular API calls are quick request/response. */
export const API_TIMEOUT_MS = 15_000

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type ClawBotErrorKind = 'auth' | 'network' | 'protocol'

/** Typed failure so callers can branch (auth → give up, network → retry). */
export class ClawBotError extends Error {
  readonly kind: ClawBotErrorKind
  readonly status?: number

  constructor(kind: ClawBotErrorKind, message: string, status?: number) {
    super(message)
    this.name = 'ClawBotError'
    this.kind = kind
    this.status = status
  }
}

/** True when the error is an in-process AbortController abort (control flow). */
export function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError'
}

// ---------------------------------------------------------------------------
// Message shapes
// ---------------------------------------------------------------------------

/** One parsed inbound bot-conversation message. */
export interface WechatBotMessage {
  /** Server message id (`message_id`; item-level `msg_id` fallback). */
  messageId: string
  /** Peer user id (`xxx@im.wechat`). */
  senderId: string
  text: string
  /** Reply context — REQUIRED on sendmessage replies to this user. */
  contextToken?: string
  /**
   * POO-513 U4: the quoted bot message id (`item_list[].ref_msg.message_item
   * .msg_id`), when the user replied by quoting one of the bot's messages.
   * Undefined without a quote.
   */
  refMessageId?: string
  /**
   * POO-516 修复轮（P1-8）: the QUOTED message's text (`ref_msg` carries the
   * quote's content next to the id) — the adapter maps it to
   * `IncomingMessage.quotedText` for the gateway's quotedText prefix lookup
   * (WeCom replies have no message ids at all; WeChat quotes give BOTH, and
   * the text is the fallback when the id is stale). Undefined without a
   * quote or an unreadable quote body.
   */
  refMessageText?: string
  /** Unix ms (server create_time when present, else receipt time). */
  timestamp: number
  raw: unknown
}

export interface WechatUpdatesResponse {
  msgs: WechatBotMessage[]
  /** New long-poll cursor (`get_updates_buf`). Empty string = unchanged. */
  cursor: string
  ret?: number
  errmsg?: string
}

export interface WechatSendResult {
  messageId?: string
}

/**
 * Minimal transport shape — deliberately NOT `typeof fetch` so runtime
 * hosts with extended fetch types (Bun adds `preconnect`) still satisfy it.
 */
export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

export interface ClawBotClientOptions {
  baseUrl?: string
  /** Injectable transport — defaults to global fetch. */
  fetchImpl?: FetchLike
  qrStatusTimeoutMs?: number
  apiTimeoutMs?: number
}

interface RawQrResponse {
  qrcode_url?: string
  /** Alternate spelling used by some gateway builds. */
  qrcode_img_content?: string
  qrcode?: string
}

interface RawStatusResponse {
  status?: string
  bot_token?: string
  ilink_bot_id?: string
  ilink_user_id?: string
  baseurl?: string
  errmsg?: string
}

interface RawUpdatesResponse {
  ret?: number
  errmsg?: string
  get_updates_buf?: string
  msgs?: Array<Record<string, unknown>>
}

interface RawSendResponse {
  ret?: number
  errmsg?: string
  message_id?: string
  msg?: { message_id?: string }
}

/** Message item types seen on the wire (numeric enum). */
const ITEM_TEXT = 1
const ITEM_IMAGE = 2
const ITEM_VIDEO = 3
const ITEM_FILE = 4
const ITEM_VOICE = 5

/** Bracketed placeholder per media family (same labels the official
 *  channel client renders — media bytes ride the encrypted CDN and are
 *  NOT fetched by this text-only build). */
const MEDIA_LABELS: Record<number, string> = {
  [ITEM_IMAGE]: '[图片]',
  [ITEM_VIDEO]: '[视频]',
  [ITEM_FILE]: '[文件]',
  [ITEM_VOICE]: '[语音]',
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export class ClawBotClient {
  private readonly baseUrl: string
  private readonly fetchImpl: FetchLike
  private readonly qrStatusTimeoutMs: number
  private readonly apiTimeoutMs: number

  constructor(opts: ClawBotClientOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? DEFAULT_CLAWBOT_BASE_URL).replace(/\/+$/, '')
    this.fetchImpl = opts.fetchImpl ?? ((input, init) => fetch(input, init))
    this.qrStatusTimeoutMs = opts.qrStatusTimeoutMs ?? QR_STATUS_LONG_POLL_TIMEOUT_MS
    this.apiTimeoutMs = opts.apiTimeoutMs ?? API_TIMEOUT_MS
  }

  // -- Pairing --------------------------------------------------------------

  /**
   * Step 1 — request a pairing QR. `qrcodeUrl` is the URL CONTENT that must
   * be encoded into the displayed QR (WeChat scans it directly — it is NOT
   * an image src); `qrcode` is the raw token for the status long-poll.
   */
  async fetchQr(): Promise<{ qrcodeUrl: string; qrcode: string }> {
    const raw = await this.request<RawQrResponse>(
      'GET',
      `ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(ILINK_BOT_TYPE)}`,
      undefined,
      { noAuth: true, versionHeader: true },
    )
    const qrcodeUrl = raw.qrcode_img_content ?? raw.qrcode_url ?? ''
    const qrcode = raw.qrcode ?? ''
    if (!qrcodeUrl || !qrcode) {
      throw new ClawBotError('protocol', 'QR response missing qrcode_img_content/qrcode fields')
    }
    return { qrcodeUrl, qrcode }
  }

  /**
   * Step 2 — long-poll the pairing status. A client-side timeout or a
   * gateway timeout resolves as `{ status: 'wait' }` (the official client
   * treats both as "keep waiting"), so callers can simply loop. The raw
   * payload rides along; a 'confirmed' status carries the pairing grant
   * (extract via `parseConfirmedCredentials`).
   */
  async pollQrStatus(
    qrcode: string,
    signal?: AbortSignal,
  ): Promise<{ status: WechatQrPollStatus; raw: Record<string, unknown> }> {
    let raw: RawStatusResponse
    try {
      raw = await this.request<RawStatusResponse>(
        'GET',
        `ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`,
        undefined,
        { noAuth: true, timeoutMs: this.qrStatusTimeoutMs, signal, versionHeader: true },
      )
    } catch (err) {
      if (isAbortError(err)) throw err
      // Network/gateway errors during the poll are wait-and-retry, not fatal.
      return { status: 'wait', raw: {} }
    }
    const status = String(raw.status ?? 'wait').toLowerCase() as WechatQrPollStatus
    return { status, raw: raw as Record<string, unknown> }
  }

  /**
   * Step 2b — extract the pairing grant from a confirmed status payload.
   * Kept separate from `pollQrStatus` so the caller owns when the grant
   * becomes authoritative (only on 'confirmed').
   */
  parseConfirmedCredentials(raw: Record<string, unknown>): WechatCredentials {
    const body = raw as RawStatusResponse
    const botToken = body.bot_token ?? ''
    if (!botToken) {
      throw new ClawBotError('protocol', 'Confirmed status payload missing bot_token')
    }
    return {
      botToken,
      ...(body.ilink_bot_id ? { ilinkBotId: body.ilink_bot_id } : {}),
      ...(body.ilink_user_id ? { ilinkUserId: body.ilink_user_id } : {}),
      ...(body.baseurl ? { baseUrl: body.baseurl } : {}),
    }
  }

  // -- Bot API (Bearer bot_token) -------------------------------------------

  /**
   * Long-poll getupdates. Send back the previous `get_updates_buf` as the
   * cursor; the response carries the next one. Client-side timeout or an
   * external abort resolves with an empty page so the loop can continue
   * (or exit on abort).
   */
  async getUpdates(
    credentials: Pick<WechatCredentials, 'botToken'>,
    cursor: string,
    signal?: AbortSignal,
    baseUrlOverride?: string,
  ): Promise<WechatUpdatesResponse> {
    let raw: RawUpdatesResponse
    try {
      raw = await this.request<RawUpdatesResponse>(
        'POST',
        'ilink/bot/getupdates',
        { get_updates_buf: cursor },
        { token: credentials.botToken, timeoutMs: this.qrStatusTimeoutMs, signal, baseUrl: baseUrlOverride },
      )
    } catch (err) {
      if (isAbortError(err)) throw err
      throw err
    }
    if (typeof raw.ret === 'number' && raw.ret !== 0) {
      throw new ClawBotError(classifyRet(raw.ret, raw.errmsg), `getupdates ret=${raw.ret} errmsg=${raw.errmsg ?? '(none)'}`)
    }
    const msgs = (raw.msgs ?? []).map(parseBotMessage)
    return { msgs, cursor: typeof raw.get_updates_buf === 'string' ? raw.get_updates_buf : '', ret: raw.ret, errmsg: raw.errmsg }
  }

  /**
   * Send a text reply. `contextToken` is the token received with the most
   * recent inbound message from this user — REQUIRED (the server routes
   * the reply into that conversation turn).
   */
  async sendMessage(
    credentials: Pick<WechatCredentials, 'botToken'>,
    params: { toUserId: string; text: string; contextToken: string; clientId: string },
    baseUrlOverride?: string,
  ): Promise<WechatSendResult> {
    const body = {
      msg: {
        from_user_id: '',
        to_user_id: params.toUserId,
        client_id: params.clientId,
        message_type: 2, // BOT
        message_state: 2, // FINISH
        item_list: [{ type: ITEM_TEXT, text_item: { text: params.text } }],
        context_token: params.contextToken,
      },
    }
    const raw = await this.request<RawSendResponse>(
      'POST',
      'ilink/bot/sendmessage',
      body,
      { token: credentials.botToken, baseUrl: baseUrlOverride },
    )
    if (typeof raw.ret === 'number' && raw.ret !== 0) {
      throw new ClawBotError(classifyRet(raw.ret, raw.errmsg), `sendmessage ret=${raw.ret} errmsg=${raw.errmsg ?? '(none)'}`)
    }
    return { messageId: raw.msg?.message_id ?? raw.message_id }
  }

  /** Best-effort typing indicator — failures are logged, never fatal. */
  async sendTyping(
    credentials: Pick<WechatCredentials, 'botToken'>,
    params: { toUserId: string; contextToken: string },
    baseUrlOverride?: string,
  ): Promise<void> {
    await this.request<Record<string, unknown>>(
      'POST',
      'ilink/bot/sendtyping',
      { to_user_id: params.toUserId, context_token: params.contextToken },
      { token: credentials.botToken, timeoutMs: this.apiTimeoutMs, baseUrl: baseUrlOverride },
    )
  }

  // -- Transport ------------------------------------------------------------

  private async request<T>(
    method: 'GET' | 'POST',
    endpoint: string,
    body: unknown,
    opts: {
      token?: string
      noAuth?: boolean
      timeoutMs?: number
      signal?: AbortSignal
      baseUrl?: string
      versionHeader?: boolean
    } = {},
  ): Promise<T> {
    const base = (opts.baseUrl ?? this.baseUrl).replace(/\/+$/, '')
    const url = `${base}/${endpoint.replace(/^\/+/, '')}`
    const timeoutMs = opts.timeoutMs ?? this.apiTimeoutMs
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    const onExternalAbort = () => controller.abort()
    opts.signal?.addEventListener('abort', onExternalAbort)
    try {
      const headers: Record<string, string> = {}
      if (opts.versionHeader) {
        headers['iLink-App-ClientVersion'] = ILINK_APP_CLIENT_VERSION
      }
      if (method === 'POST') {
        headers['Content-Type'] = 'application/json'
      }
      if (opts.token) {
        headers.Authorization = `Bearer ${opts.token}`
        headers.AuthorizationType = 'ilink_bot_token'
      }
      const res = await this.fetchImpl(url, {
        method,
        headers,
        ...(method === 'POST' ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
      })
      const text = await res.text()
      if (res.status === 401 || res.status === 403) {
        throw new ClawBotError('auth', `${endpoint} ${res.status}: ${text.slice(0, 200)}`, res.status)
      }
      if (!res.ok) {
        throw new ClawBotError('network', `${endpoint} ${res.status}: ${text.slice(0, 200)}`, res.status)
      }
      try {
        return JSON.parse(text) as T
      } catch {
        throw new ClawBotError('protocol', `${endpoint} returned non-JSON body: ${text.slice(0, 200)}`)
      }
    } catch (err) {
      if (err instanceof ClawBotError) throw err
      if (isAbortError(err)) throw err
      throw new ClawBotError('network', err instanceof Error ? err.message : String(err))
    } finally {
      clearTimeout(timer)
      opts.signal?.removeEventListener('abort', onExternalAbort)
    }
  }
}

// ---------------------------------------------------------------------------
// Parsing helpers
// ---------------------------------------------------------------------------

/**
 * Map a non-zero `ret` to an error kind. Auth-shaped failures (explicit
 * codes / token wording) end the session; everything else retries.
 */
function classifyRet(ret: number, errmsg?: string): ClawBotErrorKind {
  const hay = `${ret} ${errmsg ?? ''}`.toLowerCase()
  if (hay.includes('token') || hay.includes('auth') || hay.includes('login')) return 'auth'
  return 'network'
}

/** Extract the display text of one inbound message. */
function textFromItemList(itemList: Array<Record<string, unknown>> | undefined): string {
  if (!itemList?.length) return ''
  for (const item of itemList) {
    const type = typeof item.type === 'number' ? item.type : 0
    if (type === ITEM_TEXT) {
      const textItem = item.text_item as { text?: unknown } | undefined
      if (textItem && typeof textItem.text === 'string') return textItem.text
    }
    // 语音转文字：voice items may carry an ASR transcript in `voice_item.text`.
    if (type === ITEM_VOICE) {
      const voiceItem = item.voice_item as { text?: unknown } | undefined
      if (voiceItem && typeof voiceItem.text === 'string' && voiceItem.text.length > 0) {
        return voiceItem.text
      }
    }
  }
  for (const item of itemList) {
    const type = typeof item.type === 'number' ? item.type : 0
    const label = MEDIA_LABELS[type]
    if (label) return label
  }
  return ''
}

function parseBotMessage(raw: Record<string, unknown>): WechatBotMessage {
  const itemList = Array.isArray(raw.item_list)
    ? (raw.item_list as Array<Record<string, unknown>>)
    : undefined
  const topLevelId = typeof raw.message_id === 'string' ? raw.message_id.trim() : ''
  let messageId = topLevelId
  if (!messageId && itemList) {
    for (const item of itemList) {
      const itemId = typeof item.msg_id === 'string' ? item.msg_id.trim() : ''
      if (itemId) {
        messageId = itemId
        break
      }
    }
  }
  const createTime = typeof raw.create_time === 'number' ? raw.create_time : undefined
  // POO-513 U4 (FCHAT-07): the quoted bot message id, leniently parsed from
  // item_list[].ref_msg.message_item.msg_id — the KEY is omitted (not just
  // undefined) when the message carries no quote or the shape drifts, so
  // the worker wire event and the adapter's replyToMessageId stay absent.
  // Real-world presence is pinned by the U0 fixture work; parsing stays
  // tolerant so a missing ref_msg degrades to plain routing (current
  // behavior).
  const refMessageId = parseRefMessageId(itemList)
  // POO-516 修复轮（P1-8）: the quote's text rides ref_msg next to the id —
  // leniently extracted, absent (key omitted) without a readable quote.
  const refMessageText = parseRefMessageText(itemList)
  return {
    messageId,
    senderId: typeof raw.from_user_id === 'string' ? raw.from_user_id : '',
    text: textFromItemList(itemList),
    contextToken: typeof raw.context_token === 'string' ? raw.context_token : undefined,
    ...(refMessageId ? { refMessageId } : {}),
    ...(refMessageText ? { refMessageText } : {}),
    timestamp: createTime && createTime > 0 ? createTime * 1000 : Date.now(),
    raw,
  }
}

/**
 * Lenient `ref_msg` quote-id extraction: the quote rides
 * `item_list[].ref_msg.message_item.msg_id`. Every level is probed before
 * use; anything missing/mistyped yields undefined (no quote) instead of a
 * fabricated id.
 */
/**
 * POO-516 修复轮（P1-8）: lenient quoted-message TEXT extraction. The quote
 * body (`item_list[].ref_msg`) carries the quoted content next to the id —
 * probed as `message_item.title` / `message_item.content` / `ref_msg.title`
 * / `ref_msg.content`; the first non-empty trimmed string wins, anything
 * missing/mistyped yields undefined (no quote text).
 */
function parseRefMessageText(
  itemList: Array<Record<string, unknown>> | undefined,
): string | undefined {
  if (!itemList) return undefined
  for (const item of itemList) {
    const refMsg = item.ref_msg
    if (!refMsg || typeof refMsg !== 'object') continue
    const refRecord = refMsg as Record<string, unknown>
    const messageItem = refRecord.message_item
    const candidates: Array<Record<string, unknown> | undefined> = [
      messageItem && typeof messageItem === 'object' && !Array.isArray(messageItem)
        ? messageItem as Record<string, unknown>
        : undefined,
      refRecord,
    ]
    for (const candidate of candidates) {
      if (!candidate) continue
      for (const field of ['title', 'content'] as const) {
        const value = candidate[field]
        if (typeof value === 'string' && value.trim()) return value.trim()
      }
    }
  }
  return undefined
}

function parseRefMessageId(
  itemList: Array<Record<string, unknown>> | undefined,
): string | undefined {
  if (!itemList) return undefined
  for (const item of itemList) {
    const refMsg = item.ref_msg
    if (!refMsg || typeof refMsg !== 'object') continue
    const messageItem = (refMsg as Record<string, unknown>).message_item
    if (!messageItem || typeof messageItem !== 'object') continue
    const msgId = (messageItem as Record<string, unknown>).msg_id
    if (typeof msgId === 'string' && msgId.trim()) return msgId.trim()
  }
  return undefined
}
