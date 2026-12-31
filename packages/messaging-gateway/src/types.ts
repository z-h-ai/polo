/**
 * Core types for the messaging gateway.
 *
 * Workspace-scoped bindings, platform adapter interface, runtime state, and
 * messaging-stack logging contracts.
 */

// POO-664 U2: type-only — the optional adapter capability surface.
import type { ProcessingFeedbackChannel } from './processing-feedback'

// ---------------------------------------------------------------------------
// Platform types
// ---------------------------------------------------------------------------

export type PlatformType = 'telegram' | 'whatsapp' | 'lark' | 'wechat' | 'wecom'

// ---------------------------------------------------------------------------
// Connector channel seam (POO-512/513 U4 — Plan §1.3 verbatim + one additive
// copy getter; the five §1.3 members keep their exact signatures)
// ---------------------------------------------------------------------------

/**
 * The fixed platform-side replies of the owner gate, verbatim from the
 * connector package declarations (`ConnectorMessagingComponent.copy`).
 * zh-Hans literals — 裁决 4「服务端固定回复只做 zh-Hans」.
 */
export interface ConnectorMessagingCopy {
  strangerReply: string
  claimAccepted: string
  targetUnavailable: string
  scopeInactive: string
  /**
   * POO-516 修复轮（ROUTE-14）: the confirmation sent when a front-desk
   * landing releases the channel's pinned binding (pinned + 「新开一个」).
   * Optional — absent falls back to the server-fixed zh-Hans literal.
   */
  unpinAck?: string
}

/**
 * POO-665 U0 — the host-side INBOUND media port for one (workspace, platform).
 * The merge layer's enrichment stage calls it to download an attachment's
 * bytes and to fetch a quoted message's original content. Optional per deps:
 * a host without the port degrades to text-only enrichment (the pipeline
 * skips attachments without a localPath, as today).
 */
export interface ConnectorInboundMediaPort {
  /**
   * Download ONE attachment. Fills `localPath` on success or sets `error`
   * (`download_failed` | `too_large`) — NEVER throws (the enrichment stage
   * must not break the message chain).
   */
  downloadAttachment(input: { messageId: string; attachment: IncomingAttachment }): Promise<IncomingAttachment>
  /**
   * Fetch the original content of a quoted message. null = not retrievable
   * (the quote then degrades to id-only). Never throws.
   */
  fetchQuotedOriginal?(messageId: string): Promise<QuotedOriginal | null>
}

/** POO-665 U0: what a quoted message's original carried (best-effort). */
export interface QuotedOriginal {
  text?: string
  attachments?: Array<{ type: 'photo' | 'document'; fileId: string; fileName?: string }>
}

/**
 * Host-supplied connector-channel knowledge. When present, the gateway runs
 * the OWNER GATE in front of the legacy inbound chain for every platform
 * this deps object reports as MANAGED (§1.3 裁决序):
 *
 *   unmanaged → legacy chain, byte-identical.
 *   managed   → owner → pass; unclaimed + claim-code text → claim;
 *               everything else → stranger (one fixed reply per sender per
 *               hour; no pending record, no session, no commands).
 *
 * An owner message that passes the gate routes quote-first (outbound log
 * hit → that message's session, rebinding the channel if needed), then via
 * the channel binding; with no binding it may run slash commands, and free
 * text goes through `resolveUnboundTarget` — a non-null session id binds the
 * channel with `responseMode: 'final_only'` and routes there, null answers
 * `targetUnavailable`. After EVERY accepted owner message the gateway fires
 * `onOwnerMessageAccepted` (the PAGE-03 首条标志 source, all platforms).
 */
export interface ConnectorChannelDeps {
  isManaged(workspaceId: string, platform: PlatformType): boolean
  /** [] = the channel is not claimed by anyone yet. */
  getOwnerIds(workspaceId: string, platform: PlatformType): Promise<string[]>
  /** Redeems a claim code; false = wrong/expired/unknown (stranger treatment). */
  redeemClaimCode(workspaceId: string, platform: PlatformType, senderId: string, code: string): Promise<boolean>
  /**
   * Resolve where an owner's UNBOUND free-text message should land.
   * Returns a sessionId, or null (= reply targetUnavailable, create nothing).
   */
  resolveUnboundTarget(workspaceId: string, platform: PlatformType, msg: IncomingMessage): Promise<string | null>
  /** Fires after an owner message passed the gate and is being routed (PAGE-03 flag source). */
  onOwnerMessageAccepted?(workspaceId: string, platform: PlatformType, msg: IncomingMessage): void
  /**
   * U4-additive (NOT part of the §1.3 five): where the host exposes the
   * package-declared fixed replies. The gateway falls back to the shared
   * CONNECTOR_PACKAGES copy when this getter is absent or returns null, so
   * tests without a host still speak the shipped words.
   */
  getMessagingCopy?(workspaceId: string, platform: PlatformType): ConnectorMessagingCopy | null
  /**
   * POO-495/514 V1 缝: the host's FRONT DESK. When present, the gateway may
   * hand an owner message to the front desk BEFORE the legacy routing chain.
   * The decision is authoritative:
   *   - `{kind:'session'}`          — route into that session (`pin` also
   *     writes/refreshes the binding; without `pin` no binding is written);
   *   - `{kind:'replied'}`          — the front desk already answered on the
   *     platform; the gateway drops the message;
   *   - `{kind:'unavailable'}`      — the front desk declined; the gateway
   *     answers `targetUnavailable` and creates nothing.
   * Absent (or not installed) → the legacy chain runs byte-identical.
   */
  routeWithFrontDesk?(
    workspaceId: string,
    platform: PlatformType,
    msg: IncomingMessage,
    ctx: FrontDeskRouteContext,
  ): Promise<FrontDeskRouteDecision>
  /**
   * POO-514 V1 缝: the source line for a session (`{项目名} › {会话标题}`,
   * optional deep link). Used when the front desk or a host surface needs to
   * name a session on the platform side. null = no source line available.
   */
  getSessionSourceLine?(
    sessionId: string,
    platform: PlatformType,
  ): Promise<{ text: string; linkUrl?: string } | null>
  /**
   * POO-665 U0: the host's INBOUND media port for this platform (download +
   * quote fetch). null/absent = no media surface — the enrichment stage
   * passes messages through unchanged.
   */
  getInboundMediaPort?(workspaceId: string, platform: PlatformType): ConnectorInboundMediaPort | null
  /**
   * POO-665 U0: the host's EXTRA merge-exempt predicate (gestures etc.).
   * OR-ed with the built-in exempt set (slash / bare number / retry word) —
   * an exempt message never waits in a merge window.
   */
  isMergeExempt?(text: string): boolean
}

/**
 * POO-514 V1: what the gateway already knows about the sender when asking the
 * front desk to route. Both fields are best-effort hints from the incoming
 * message (the pinned binding of this channel, the session a quote resolves
 * to); the front desk may ignore them.
 */
export interface FrontDeskRouteContext {
  /** The channel's CURRENT binding targets this session (any pinned state). */
  pinnedSessionId?: string
  /** The quoted message resolved to this session via the outbound log. */
  quotedSessionId?: string
  /**
   * POO-578 真机缺口③ (2026-12-29 实证): the delivery-route race. The front
   * desk dispatches the deferred/landed message INTO the session during the
   * pick (sendMessage), so a fast turn's reply event can fire BEFORE the
   * gateway registers the reply-delivery route from the returned decision
   * (observed: reply event 09:25:53.949, route registered 09:25:53.953 — the
   * reply hit zero targets and silently vanished). The gateway hands this
   * callback in; the controller invokes it THE MOMENT a session is
   * picked/created — before its first sendMessage — so the reply route
   * always exists before the first reply event.
   */
  onLanded?: (sessionId: string) => void
}

/**
 * POO-514 V1: the front desk's verdict for one inbound message. See
 * {@link ConnectorChannelDeps.routeWithFrontDesk} for who acts on each kind.
 */
export type FrontDeskRouteDecision =
  | {
      kind: 'session'
      sessionId: string
      pin?: boolean
      /**
       * POO-665 U2/U3: the landing text the gateway must deliver through the
       * `sendToSession` pipeline (quote-forward line + user text + notes).
       * Absent = send `msg.text` (the pure-text front desk path, byte
       * unchanged). Present ⇒ the gateway takes the attachment-bearing
       * pipeline path so the batch's media actually lands.
       */
      text?: string
    }
  | {
      kind: 'replied'
      /**
       * POO-516 修复轮（P1-1）: the session the message LANDED in. The
       * gateway keeps a non-pinned final_only delivery binding for it —
       * the reply-delivery route — without re-arming an inbound bypass
       * (the front desk still sees every next message; 易错 #1 intact).
       * When the landing DIFFERS from the channel's PINNED session the
       * gateway releases the pin (ROUTE-14: 新开一个/换个话题 不再被钉死).
       */
      landedSessionId?: string
      /**
       * POO-664 r2 (P1-1 dispatched): true ⇔ this decision REALLY dispatched
       * the user's text into `landedSessionId` via sessionPort.sendMessage —
       * a session event WILL arrive. false ⇔ landing/focus move only (新开
       * 一个 with empty text, list acks, 选项问句) — no session event can
       * ever settle the feedback, so the consumer settles immediately.
       * Absent = an OLD front desk (pre-dispatched) — consumers settle
       * (向不残留失败; the old behavior never had feedback to strand).
       */
      dispatched?: boolean
      /**
       * POO-664: true ⇔ the decision ALSO delivered a visible reply text on
       * the platform (问句/回执 — the question IS a response, FEED-10).
       * The controller maps it from `decision.reply !== undefined`.
       */
      replySent?: boolean
    }
  | { kind: 'unavailable' }
  | { kind: 'passthrough' }

// ---------------------------------------------------------------------------
// Connector channel seam (POO-512/513 U4 — Plan §1.3 verbatim + one additive
// copy getter; the five §1.3 members keep their exact signatures)
// ---------------------------------------------------------------------------

/**
 * The fixed platform-side replies of the owner gate, verbatim from the
 * connector package declarations (`ConnectorMessagingComponent.copy`).
 * zh-Hans literals — 裁决 4「服务端固定回复只做 zh-Hans」.
 */
export interface ConnectorMessagingCopy {
  strangerReply: string
  claimAccepted: string
  targetUnavailable: string
  scopeInactive: string
}

/**
 * Host-supplied connector-channel knowledge. When present, the gateway runs
 * the OWNER GATE in front of the legacy inbound chain for every platform
 * this deps object reports as MANAGED (§1.3 裁决序):
 *
 *   unmanaged → legacy chain, byte-identical.
 *   managed   → owner → pass; unclaimed + claim-code text → claim;
 *               everything else → stranger (one fixed reply per sender per
 *               hour; no pending record, no session, no commands).
 *
 * An owner message that passes the gate routes quote-first (outbound log
 * hit → that message's session, rebinding the channel if needed), then via
 * the channel binding; with no binding it may run slash commands, and free
 * text goes through `resolveUnboundTarget` — a non-null session id binds the
 * channel with `responseMode: 'final_only'` and routes there, null answers
 * `targetUnavailable`. After EVERY accepted owner message the gateway fires
 * `onOwnerMessageAccepted` (the PAGE-03 首条标志 source, all platforms).
 */
export interface ConnectorChannelDeps {
  isManaged(workspaceId: string, platform: PlatformType): boolean
  /** [] = the channel is not claimed by anyone yet. */
  getOwnerIds(workspaceId: string, platform: PlatformType): Promise<string[]>
  /** Redeems a claim code; false = wrong/expired/unknown (stranger treatment). */
  redeemClaimCode(workspaceId: string, platform: PlatformType, senderId: string, code: string): Promise<boolean>
  /**
   * Resolve where an owner's UNBOUND free-text message should land.
   * Returns a sessionId, or null (= reply targetUnavailable, create nothing).
   */
  resolveUnboundTarget(workspaceId: string, platform: PlatformType, msg: IncomingMessage): Promise<string | null>
  /** Fires after an owner message passed the gate and is being routed (PAGE-03 flag source). */
  onOwnerMessageAccepted?(workspaceId: string, platform: PlatformType, msg: IncomingMessage): void
  /**
   * U4-additive (NOT part of the §1.3 five): where the host exposes the
   * package-declared fixed replies. The gateway falls back to the shared
   * CONNECTOR_PACKAGES copy when this getter is absent or returns null, so
   * tests without a host still speak the shipped words.
   */
  getMessagingCopy?(workspaceId: string, platform: PlatformType): ConnectorMessagingCopy | null
}

// ---------------------------------------------------------------------------
// Logger
// ---------------------------------------------------------------------------

export interface MessagingLogContext {
  component?: string
  workspaceId?: string
  sessionId?: string
  platform?: string
  channelId?: string
  bindingId?: string
  event?: string
}

export type MessagingLogMeta = Record<string, unknown>

/**
 * Structured logger used by the messaging stack.
 *
 * Implementations should write structured logs and preserve contextual fields
 * added via `child(...)`.
 */
export interface MessagingLogger {
  info(message: string, meta?: MessagingLogMeta): void
  warn(message: string, meta?: MessagingLogMeta): void
  error(message: string, meta?: MessagingLogMeta): void
  child(context: MessagingLogContext): MessagingLogger
}

// ---------------------------------------------------------------------------
// Runtime platform status
// ---------------------------------------------------------------------------

export type MessagingPlatformRuntimeState =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'reconnect_required'
  | 'error'

export interface MessagingPlatformRuntimeInfo {
  platform: PlatformType
  configured: boolean
  connected: boolean
  state: MessagingPlatformRuntimeState
  identity?: string
  lastError?: string
  updatedAt: number
}

// ---------------------------------------------------------------------------
// Adapter capabilities
// ---------------------------------------------------------------------------

export interface AdapterCapabilities {
  messageEditing: boolean
  inlineButtons: boolean
  maxButtons: number
  maxMessageLength: number
  markdown: 'v2' | 'whatsapp' | 'lark-post'
  webhookSupport: boolean
  /**
   * POO-495/514 V1: the adapter can carry a deep link inside outbound text
   * (the source line's `linkUrl` stays clickable). Optional — every adapter
   * that predates the field is link-less by default, so absent = false.
   */
  outboundLinks?: boolean
  /**
   * POO-552 (U2/D3): what the adapter can do with chat media. Adapters that
   * don't declare `media` have no media surface — the gateway treats them as
   * text-only (wechat today). `inbound` lists the attachment kinds the
   * adapter may emit; `outboundImage`/`outboundFile` gate the send paths.
   */
  media?: {
    inbound: Array<'photo' | 'document'>
    outboundImage: boolean
    outboundFile: boolean
  }
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

export interface IncomingMessage {
  platform: PlatformType
  channelId: string
  /**
   * POO-552 (U2): the platform chat kind the message arrived in — `'p2p'`
   * (direct message) or `'group'`. Populated by adapters that know it (Lark
   * `chat_type` today); undefined keeps the legacy "assume DM" reading.
   * Read-side tolerant: a missing value must never change routing.
   */
  chatType?: 'p2p' | 'group'
  /**
   * Telegram supergroup forum topic id (`message_thread_id`). Undefined for
   * DMs, the General topic, and non-forum chats. Only Telegram populates this.
   */
  threadId?: number
  messageId: string
  senderId: string
  senderName?: string
  /**
   * Platform-native username if the user has one set. Telegram supplies this
   * via `from.username`; WhatsApp/Lark may leave it undefined. Used by the
   * access-control layer to render friendlier "pending requests" rows in the
   * Settings UI without forcing the operator to read raw user_ids.
   */
  senderUsername?: string
  /**
   * `true` when the platform marks the sender as a bot (Telegram `from.is_bot`).
   * Adapters use this to silently drop bot-to-bot traffic before it reaches
   * the router; surfaces in `IncomingMessage` so access-control can audit.
   */
  senderIsBot?: boolean
  text: string
  attachments?: IncomingAttachment[]
  replyToMessageId?: string
  /**
   * POO-495/514 V1: the visible text of the message being replied to, when
   * the platform exposes it (WeCom/Feishu quote frames; Telegram/WhatsApp
   * leave it undefined and reply via `replyToMessageId` + the outbound log).
   * Adapters fill it best-effort — the front desk uses it to find the quoted
   * conversation when the message id alone is not resolvable.
   */
  quotedText?: string
  timestamp: number
  raw: unknown
  /**
   * POO-665 U0 — the merge layer stamps EVERY message it dispatches (single
   * batches included): `batchId` is the LAST message's id of the batch,
   * `messageIds` lists every original id in arrival order (664's token
   * binding settles each one).
   */
  merged?: MergedBatchMeta
  /**
   * POO-665 U0 — the rendered quote-forward line (七语, from the shared copy
   * table). The landing text composes it as the FIRST line; gesture matching
   * never sees it.
   */
  quoteLine?: string
  /**
   * POO-665 U0 — model-face notes (zh-Hans literals, NOT i18n) for media the
   * model cannot see (failed downloads, voice/sticker/video). Composed into
   * the landing text AFTER the user's own words.
   */
  attachmentNotes?: string[]
}

/** POO-665 U0: one dispatched merge batch's identity. */
export interface MergedBatchMeta {
  /** The batch's LAST message id. */
  batchId: string
  /** Every original message id, arrival order. */
  messageIds: string[]
}

export interface IncomingAttachment {
  type: 'photo' | 'document' | 'voice' | 'video' | 'audio' | 'sticker' | 'other'
  fileId: string
  fileName?: string
  mimeType?: string
  fileSize?: number
  /**
   * Absolute path on local disk where the adapter has already downloaded the
   * blob. When set, the router wraps it with `readFileAttachment()` and
   * forwards it as a `FileAttachment` to the session. Adapters that emit
   * attachments MUST populate this — attachments without `localPath` are
   * dropped by the router.
   */
  localPath?: string
  /**
   * POO-665 U0: `'quote'` = this attachment belongs to the QUOTED message
   * (fetched via fetchQuotedOriginal). It ingests into the session so the
   * model sees the quoted image/file, but the background ARCHIVE leg skips
   * it (首次到达已归档 — re-archiving would fire a 同名改名 receipt).
   */
  role?: 'quote'
  /**
   * POO-665 U0: why this attachment has no localPath. `'unsupported'` =
   * the platform reports a kind Polo cannot process (voice/video/sticker) —
   * the message still routes (the model gets a note) and the 10s image-pair
   * window is NOT armed for it.
   */
  error?: 'unsupported' | 'download_failed' | 'too_large' | 'prepare_timeout'
  /**
   * POO-665 (实现注记): the ORIGINAL message id this attachment rode in on.
   * A merge batch dispatches under the LAST message's id, but a platform
   * resource key is scoped to its own message — the download must address
   * the attachment's source message, not the batch's head. Absent (legacy
   * adapters) → the batch message's id is used, as the Plan's literal shape.
   */
  sourceMessageId?: string
}

export interface SentMessage {
  platform: PlatformType
  channelId: string
  messageId: string
}

export interface InlineButton {
  id: string
  label: string
  data?: string
}

export interface ButtonPress {
  platform: PlatformType
  channelId: string
  /** Forum topic id of the message the button was attached to (Telegram). */
  threadId?: number
  messageId: string
  senderId: string
  /** Optional sender display name (Telegram first name). For UI / pending list. */
  senderName?: string
  /** Optional sender username (Telegram @username, no `@`). For UI / pending list. */
  senderUsername?: string
  /** True when the platform marks the sender as a bot. Access control silent-drops these. */
  senderIsBot?: boolean
  buttonId: string
  data?: string
}

/**
 * Per-call options for outbound adapter operations. Currently only Telegram
 * uses `threadId` (forum topic posting); other adapters ignore extra fields.
 */
export interface SendOptions {
  /** Telegram forum topic to post into. Undefined → DM or General topic. */
  threadId?: number
}

// ---------------------------------------------------------------------------
// Adapter interface
// ---------------------------------------------------------------------------

export interface PlatformConfig {
  token?: string
  webhookUrl?: string
  webhookSecretToken?: string
  /**
   * Telegram only: a configured supergroup chatId. When set, the adapter
   * accepts messages from that chat (in addition to DMs); when unset,
   * the adapter is DM-only as before.
   */
  acceptedSupergroupChatId?: string
  /** Optional logger for adapter-level diagnostics. */
  logger?: MessagingLogger
  [key: string]: unknown
}

export interface PlatformAdapter {
  readonly platform: PlatformType
  readonly capabilities: AdapterCapabilities

  initialize(config: PlatformConfig): Promise<void>
  destroy(): Promise<void>
  isConnected(): boolean

  onMessage(handler: (msg: IncomingMessage) => Promise<void>): void
  onButtonPress(handler: (press: ButtonPress) => Promise<void>): void

  sendText(channelId: string, text: string, opts?: SendOptions): Promise<SentMessage>
  editMessage(channelId: string, messageId: string, text: string, opts?: SendOptions): Promise<void>
  sendButtons(channelId: string, text: string, buttons: InlineButton[], opts?: SendOptions): Promise<SentMessage>
  sendTyping(channelId: string, opts?: SendOptions): Promise<void>
  sendFile(channelId: string, file: Buffer, filename: string, caption?: string, opts?: SendOptions): Promise<SentMessage>

  /**
   * Clear the inline keyboard on a previously-sent message. Optional because
   * only platforms with inline-button support (currently Telegram) need it.
   * Errors are the caller's concern — most implementations should swallow
   * "message can't be edited" since it's non-fatal.
   */
  clearButtons?(channelId: string, messageId: string, opts?: SendOptions): Promise<void>

  /**
   * Update the set of chats the adapter accepts inbound messages from at
   * runtime, without restarting the polling loop. Telegram uses this to
   * (de)authorise a supergroup chatId after the user pairs/unpairs it in
   * Settings. Adapters that don't have a configurable filter can implement
   * this as a no-op.
   */
  setAcceptedSupergroupChatId?(chatId: string | undefined): void

  /**
   * Telegram-only: create a new forum topic in a supergroup. Used by
   * automation integrations that auto-spawn topics per session. Other
   * platforms throw or omit the method.
   */
  createForumTopic?(chatId: string, name: string): Promise<{ threadId: number; name: string }>

  /** Webhook handler for headless server (Telegram only). */
  handleWebhook?(request: Request): Promise<Response>

  /**
   * POO-664 U2: the OPTIONAL processing-feedback surface (飞书表情 / 微信
   * 正在输入). Absent → the coordinator treats the platform as 无表现
   * (企微/钉钉 today). Every method swallows its own failures — the
   * feedback must never block the message main chain.
   */
  processingFeedback?: ProcessingFeedbackChannel
}

// ---------------------------------------------------------------------------
// Channel binding
// ---------------------------------------------------------------------------

/**
 * How agent output is rendered to the chat.
 *
 * - `streaming` — legacy behaviour: live edits during the final turn, and
 *   every intermediate `text_complete` starts a fresh message. Produces
 *   multiple messages per agent run. Kept for parity with in-app UI.
 * - `progress` — one evolving message per run. Posts a "💭 thinking…"
 *   bubble on first activity, edits it as tools run, replaces it with
 *   the final answer on `complete`. Intermediate assistant text is
 *   dropped. Default for new bindings.
 * - `final_only` — silent until `complete`, then one message with the
 *   final text. Nothing is posted if the run has no final text.
 */
export type ResponseMode = 'streaming' | 'progress' | 'final_only'

/**
 * Per-binding access policy.
 *
 * - `inherit`     — defer to the platform's owners list (default for new bindings).
 * - `allow-list`  — only senders in `allowedSenderIds` may route to the bound session.
 * - `open`        — anyone in an accepted chat may route. Used as the migration
 *                   default for bindings created before access control existed,
 *                   and for explicitly-public bindings (e.g. support bots).
 */
export type BindingAccessMode = 'inherit' | 'allow-list' | 'open'

export interface BindingConfig {
  /** How outbound agent output is rendered. Default: 'progress' */
  responseMode: ResponseMode
  /**
   * @deprecated Use `responseMode` instead. Retained so persisted configs
   * written by older versions keep validating; the renderer ignores this
   * field when `responseMode` is present.
   */
  streamResponses: boolean
  /** Show compact tool activity summaries. Default: false */
  showToolActivity: boolean
  /** WHERE approval happens (not WHETHER — session mode is authoritative). */
  approvalChannel: 'chat' | 'app'
  /** Telegram edit interval in ms. ~3500ms stays under 20 edits/min. */
  editIntervalMs: number
  /**
   * Per-binding access mode. Governs Router.route() admission for this
   * binding only. Defaults vary by migration vs. fresh creation:
   *  - Fresh bindings (created after access control shipped): `'inherit'`.
   *  - Migrated bindings (legacy data with no field set): `'open'` so prod
   *    behaviour is unchanged until the owner explicitly locks down.
   */
  accessMode: BindingAccessMode
  /**
   * Sender ids permitted to route into this binding when `accessMode === 'allow-list'`.
   * Ignored otherwise. The list is platform-native (Telegram numeric user_id
   * as a string).
   */
  allowedSenderIds: string[]
  /**
   * POO-516 修复轮（P1-1）: `'front-desk'` marks the non-pinned REPLY
   * DELIVERY route the gateway keeps after a front-desk landing. It carries
   * outbound fan-out only — inbound routing stays with the front desk (the
   * owner-gate branch consults pinned bindings exclusively) and the legacy
   * migration (存过渡绑定 unbind) must NOT sweep it.
   */
  routeSource?: 'front-desk'
}

export const DEFAULT_BINDING_CONFIG: BindingConfig = {
  responseMode: 'progress',
  streamResponses: true,
  showToolActivity: false,
  approvalChannel: 'chat',
  editIntervalMs: 3500,
  accessMode: 'inherit',
  allowedSenderIds: [],
}

export function getDefaultBindingConfig(platform: PlatformType): BindingConfig {
  return {
    ...DEFAULT_BINDING_CONFIG,
    approvalChannel: platform === 'whatsapp' ? 'app' : DEFAULT_BINDING_CONFIG.approvalChannel,
  }
}

export function normalizeBindingConfig(
  platform: PlatformType,
  config?: Partial<BindingConfig>,
): BindingConfig {
  const base = getDefaultBindingConfig(platform)
  const resolvedResponseMode: ResponseMode =
    config?.responseMode ??
    (config?.streamResponses === false ? 'final_only' : config?.streamResponses === true ? 'streaming' : base.responseMode)

  // Migration rule: if a persisted config predates access control (no
  // `accessMode` field), treat the binding as `'open'` so prod behaviour
  // doesn't change silently. Owners explicitly lock down via Settings.
  const accessMode: BindingAccessMode =
    config?.accessMode ?? (config !== undefined ? 'open' : base.accessMode)

  const allowedSenderIds = Array.isArray(config?.allowedSenderIds)
    ? [...config!.allowedSenderIds]
    : []

  return {
    ...base,
    ...config,
    responseMode: resolvedResponseMode,
    approvalChannel: platform === 'whatsapp' ? 'app' : (config?.approvalChannel ?? base.approvalChannel),
    accessMode,
    allowedSenderIds,
  }
}

export interface ChannelBinding {
  id: string
  workspaceId: string
  sessionId: string
  platform: PlatformType
  channelId: string
  /**
   * Telegram supergroup forum topic id. Undefined = DM, General topic, or
   * non-Telegram. Eviction on `bind()` keys on `(platform, channelId, threadId ?? null)`,
   * so DMs and topics in the same supergroup are independently bindable.
   */
  threadId?: number
  channelName?: string
  /**
   * POO-495/514 V1: the channel is deliberately pinned to this session from
   * the app (menu 钉住). Read-tolerant: rows persisted before the field
   * existed load with `pinned === undefined` (= not pinned), and only
   * `pinned === true` counts as pinned. Absent/undefined never means pinned.
   */
  pinned?: boolean
  /**
   * POO-552 (U6/D2): the platform chat kind this binding was created in
   * (`'p2p'` direct message or `'group'`), stamped from the inbound message
   * that created it. Read-tolerant per Plan §6: rows persisted before the
   * field existed (and bindings created without a message context) read as
   * `'p2p'` — the outbound file gate refuses ONLY on an explicit 'group'.
   */
  chatType?: 'p2p' | 'group'
  enabled: boolean
  createdAt: number
  config: BindingConfig
}

// ---------------------------------------------------------------------------
// Gateway config (persisted per workspace)
// ---------------------------------------------------------------------------

/**
 * Workspace-level Telegram supergroup ("forum") configuration. When set,
 * the adapter accepts messages from this chat (in addition to DMs) and
 * sessions can be bound to specific topics inside it.
 *
 * Captured by typing `/pair <code>` in the supergroup with a workspace-
 * supergroup-kind pairing code. The bot reads the chat title from
 * `getChat()` once and stores it for display only.
 */
export interface TelegramSupergroupConfig {
  /** Telegram chat_id of the supergroup, e.g. `"-1001234567890"`. */
  chatId: string
  /** Display title captured at pairing time. Refreshed on next successful connect. */
  title: string
  /** Unix-ms timestamp when the supergroup was paired. */
  capturedAt: number
}

/**
 * Workspace-level access policy for a messaging platform.
 *
 * - `open`        — anyone in an accepted chat can run pre-binding commands
 *                   (`/new`, `/bind`) and bound chats fall back to their own
 *                   `BindingConfig.accessMode` for routing.
 * - `owner-only`  — pre-binding commands require sender to be on the
 *                   platform's `owners` list. Bindings whose `accessMode`
 *                   is `'inherit'` use the same list as their allow-list.
 *
 * Defaults vary by migration vs. fresh setup:
 *  - Fresh workspaces pairing the bot for the first time → `'owner-only'`.
 *  - Existing workspaces that predate access control → `'open'` so the
 *    Settings UI can show a "Lock down" banner without breaking traffic.
 */
export type PlatformAccessMode = 'open' | 'owner-only'

/**
 * A user authorised to interact with the workspace's bot. Platform-native
 * `userId` (Telegram numeric user_id as a string). `displayName` and
 * `username` are best-effort metadata captured when the user pairs or sends
 * a message; they're for UI rendering only.
 */
export interface PlatformOwner {
  userId: string
  displayName?: string
  username?: string
  /** Unix-ms when this owner was added to the list. */
  addedAt: number
}

/**
 * Why a sender ended up in the pending list. Drives the UI's "Allow"
 * button: promoting a workspace-level reject is different from promoting
 * a binding-allow-list reject, and conflating them silently was a real
 * privilege-escalation footgun.
 *
 * - `not-owner` — workspace-level pre-binding reject. Allowing means
 *   adding the sender to `platforms.{platform}.owners`.
 * - `not-on-binding-allowlist` — binding-level reject. Allowing means
 *   appending the sender to that binding's `allowedSenderIds`, NOT
 *   touching workspace owners.
 */
export type PendingRejectReason = 'not-owner' | 'not-on-binding-allowlist'

/**
 * A sender the gateway recently rejected. Surfaces in the Settings UI so
 * the operator can promote them with one click instead of typing numeric
 * ids by hand.
 *
 * The store is bounded (LRU + TTL) — see `pending-senders.ts`. Persistence
 * is best-effort: losing the file just means the operator has to wait for
 * the user to attempt access again.
 *
 * Same `(platform, userId)` is allowed to appear multiple times when the
 * sender hits *different* bindings — the operator needs to see (and
 * decide on) each binding-level reject separately rather than having
 * the second silently overwrite the first.
 */
export interface PendingSender {
  /** Platform identity. */
  platform: PlatformType
  userId: string
  displayName?: string
  username?: string
  /** Unix-ms of the most recent rejected attempt. */
  lastAttemptAt: number
  /** Total attempts since this sender first appeared in the pending list. */
  attemptCount: number
  /**
   * Why the sender was rejected. Optional for back-compat with persisted
   * entries written by an earlier build that lacked the field; missing
   * `reason` is treated as `'not-owner'` (the safer default).
   */
  reason?: PendingRejectReason
  /**
   * Binding the reject was scoped to. Only present when
   * `reason === 'not-on-binding-allowlist'`. Lets the operator's "Allow"
   * action target the right binding's `allowedSenderIds`.
   */
  bindingId?: string
  sessionId?: string
  channelId?: string
  threadId?: number
}

export interface MessagingConfig {
  enabled: boolean
  platforms: {
    telegram?: {
      enabled: boolean
      /**
       * Optional configured supergroup. Adapter accepts messages from this
       * chat in addition to DMs. Sessions can bind to specific topics within.
       */
      supergroup?: TelegramSupergroupConfig
      /**
       * Workspace-level access policy. Missing field = `'open'` for back-
       * compat with workspaces that predate access control. Fresh setups
       * land on `'owner-only'` automatically (registry sets it on first pair).
       */
      accessMode?: PlatformAccessMode
      /**
       * Telegram user ids permitted to drive the bot at workspace level.
       * Gates `/new`, `/bind`, `/unbind`, `/status`, `/stop` and serves as
       * the default sender allow-list for bindings whose `accessMode === 'inherit'`.
       *
       * `/pair` itself stays open: if the list is empty, the first
       * successful redeem seeds the list with the consuming sender. After
       * that, only existing owners may redeem further codes.
       */
      owners?: PlatformOwner[]
    }
    whatsapp?: {
      enabled: boolean
      /**
       * When true, messages sent from other devices on the same WA account
       * to the self-JID (your own number) are routed to a bound session.
       * The worker filters its own echoes via sent-ID tracking + a response
       * prefix. Defaults to `true` when unset — the no-second-phone flow is
       * the expected UX for new users.
       */
      selfChatMode?: boolean
    }
    lark?: {
      enabled: boolean
      /**
       * Which Lark/Feishu domain the bot belongs to. A bot is registered
       * with one Open Platform — they're separate ecosystems despite
       * sharing the same SDK + protocols.
       *  - `lark` → open.larksuite.com (international)
       *  - `feishu` → open.feishu.cn (China)
       */
      domain?: 'lark' | 'feishu'
    }
    wechat?: {
      enabled: boolean
    }
    /** POO-516 V11: the wecom row exists for the runtime state table +
     * disconnect writes; the CHANNEL itself is connector-owned (never in
     * the built-in restore/inspection arrays). */
    wecom?: {
      enabled: boolean
    }
  }
}

export const DEFAULT_MESSAGING_CONFIG: MessagingConfig = {
  enabled: false,
  platforms: {},
}
