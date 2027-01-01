/**
 * BridgedAdapter — a transport-less adapter for CONNECTOR-MANAGED channels
 * (POO-513 U4). The real transport lives OUTSIDE the gateway: the host (U6/U7
 * feishu channel orchestrator) already owns the platform connection and
 * hands this adapter a single async function that delivers one text message.
 *
 * Deliberately minimal:
 *   - NO inbound: the platform's inbound messages enter the gateway through
 *     the connector channel path (owner gate), not through an adapter
 *     message loop — `onMessage`/`onButtonPress` accept handlers but the
 *     adapter never fires them.
 *   - TEXT ONLY: messageEditing:false / inlineButtons:false (the renderer
 *     already degrades both to plain sends) and `maxMessageLength: 4000`
 *     (the tightest platform cap of the managed set, leaving headroom for
 *     the platform's own envelope).
 *   - Everything else (edit/buttons/files/webhooks) throws — a caller that
 *     reaches them is a bug, and pretending success would lose content.
 */

import type {
  AdapterCapabilities,
  ButtonPress,
  IncomingMessage,
  InlineButton,
  MessagingLogger,
  PlatformAdapter,
  PlatformConfig,
  PlatformType,
  SendOptions,
  SentMessage,
} from '../../types'
import type { ProcessingFeedbackChannel } from '../../processing-feedback'

const NOOP_LOGGER: MessagingLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => NOOP_LOGGER,
}

export interface BridgedAdapterOptions {
  /** The connector platform this adapter fronts (e.g. 'lark', 'wechat'). */
  platform: PlatformType
  /**
   * The outbound delivery delegate — the ONLY capability this adapter has.
   * Receives the raw text (already length-capped by the renderer) and
   * resolves with the platform message id used for quote-reply routing.
   * A rejection propagates to the renderer (failed send = logged, retried
   * by the next event), mirroring every other adapter.
   */
  sendText: (channelId: string, text: string) => Promise<{ messageId: string }>
  /**
   * POO-495/514 V1: declare `capabilities.outboundLinks` — the host's bridge
   * renders embedded links (the outbound source line stays clickable). Only
   * `true` sets the flag; the default stays link-less (absent = false), so
   * existing hosts keep their old capability surface.
   */
  outboundLinks?: boolean
  /**
   * POO-664 U3: the OPTIONAL processing-feedback surface (飞书表情 today).
   * The gateway's coordinator reads it off the adapter; a host that doesn't
   * supply one leaves the field undefined — the coordinator then treats the
   * platform as 无表现 (企微 today's 空实现位).
   */
  processingFeedback?: ProcessingFeedbackChannel
  /**
   * POO-665 U4: the OPTIONAL outbound file delegate (the send_chat_file
   * tool's delivery leg). When present the adapter declares media
   * capabilities ({@link BridgedAdapterOptions.inboundMedia} for the inbound
   * list, outboundImage/outboundFile always true); WITHOUT it the capability
   * surface stays exactly as before and `sendFile` keeps throwing.
   */
  sendFile?: (channelId: string, file: Buffer, filename: string, caption?: string) => Promise<{ messageId: string }>
  /** POO-665 U4: the inbound attachment kinds this channel may emit. */
  inboundMedia?: Array<'photo' | 'document'>
  /** Optional logger. */
  logger?: MessagingLogger
}

export class BridgedAdapter implements PlatformAdapter {
  readonly platform: PlatformType
  readonly capabilities: AdapterCapabilities
  /** POO-664 U3: the optional processing-feedback surface (undefined = none). */
  readonly processingFeedback: ProcessingFeedbackChannel | undefined

  private readonly deliver: (channelId: string, text: string) => Promise<{ messageId: string }>
  /** POO-665 U4: the outbound file delegate (undefined = not supported). */
  private readonly deliverFile: ((channelId: string, file: Buffer, filename: string, caption?: string) => Promise<{ messageId: string }>) | undefined
  private readonly log: MessagingLogger
  private connected = false
  private initialized = false
  /**
   * POO-513 U7: the inbound door. The gateway wires its owner-gate chain via
   * `onMessage`; the channel orchestrator feeds mapped platform events in
   * through {@link emitIncoming}. Single handler by design — the gateway's
   * wireAdapter is the ONLY registrar (the orchestrator never registers its
   * own, so there is nothing to overwrite).
   */
  private messageHandler: ((msg: IncomingMessage) => Promise<void>) | null = null

  constructor(options: BridgedAdapterOptions) {
    if (!options.platform) throw new Error('BridgedAdapter: platform is required')
    if (typeof options.sendText !== 'function') throw new Error('BridgedAdapter: sendText delegate is required')
    this.platform = options.platform
    this.capabilities = {
      messageEditing: false,
      inlineButtons: false,
      maxButtons: 0,
      maxMessageLength: 4000,
      markdown: 'whatsapp',
      webhookSupport: false,
      ...(options.outboundLinks === true ? { outboundLinks: true } : {}),
      // POO-665 U4: media capability ONLY with a real file delegate — an
      // adapter whose host cannot send files must keep the text-only surface
      // (the visibility probe and the send gate both read this).
      ...(options.sendFile
        ? { media: { inbound: options.inboundMedia ?? [], outboundImage: true, outboundFile: true } }
        : {}),
    }
    this.deliver = options.sendText
    this.deliverFile = options.sendFile
    this.processingFeedback = options.processingFeedback
    this.log = (options.logger ?? NOOP_LOGGER).child({
      component: 'bridged-adapter',
      platform: options.platform,
    })
  }

  /** No transport to set up — mark the adapter live for the gateway. */
  async initialize(_config: PlatformConfig): Promise<void> {
    // 幂等无害（POO-513 审查修复轮 P1-1 裁定）：a host may initialize the
    // adapter before handing it to the registry, and the registry
    // initializes AGAIN on the production registration path — the second
    // call must be a no-op, not an error (the old throw turned the
    // double-init into a channel-start failure).
    if (this.initialized) {
      this.connected = true
      return
    }
    this.initialized = true
    this.connected = true
    this.log.info('bridged adapter initialized', { event: 'bridged_adapter_initialized' })
  }

  async destroy(): Promise<void> {
    // Nothing to tear down — the transport is the host's.
    this.initialized = false
    this.connected = false
  }

  isConnected(): boolean {
    return this.connected
  }

  onMessage(handler: (msg: IncomingMessage) => Promise<void>): void {
    // Inbound on managed platforms rides the connector channel; the gateway
    // registers its chain here and the orchestrator emits into it.
    this.messageHandler = handler
  }

  /**
   * POO-513 U7: feed one mapped platform event into the gateway's inbound
   * chain (the same path a transport adapter's message loop would take).
   * Handler exceptions are isolated — a broken route must not kill the
   * consumer loop.
   */
  emitIncoming(msg: IncomingMessage): void {
    const handler = this.messageHandler
    if (!handler) {
      this.log.warn('bridged inbound dropped — gateway chain not wired yet', {
        event: 'bridged_inbound_dropped',
        messageId: msg.messageId,
      })
      return
    }
    void handler(msg).catch((err) => {
      this.log.error('bridged inbound handler failed', {
        event: 'bridged_inbound_failed',
        messageId: msg.messageId,
        error: err,
      })
    })
  }

  onButtonPress(_handler: (press: ButtonPress) => Promise<void>): void {
    // Managed platforms are text-only this stage — no buttons can arrive.
  }

  async sendText(channelId: string, text: string, _opts?: SendOptions): Promise<SentMessage> {
    const result = await this.deliver(channelId, text)
    return {
      platform: this.platform,
      channelId,
      messageId: result.messageId,
    }
  }

  async editMessage(
    _channelId: string,
    _messageId: string,
    _text: string,
    _opts?: SendOptions,
  ): Promise<void> {
    throw new Error(`BridgedAdapter(${this.platform}): message editing not supported`)
  }

  async sendButtons(
    _channelId: string,
    _text: string,
    _buttons: InlineButton[],
    _opts?: SendOptions,
  ): Promise<SentMessage> {
    // The renderer checks `capabilities.inlineButtons` and degrades to a
    // plain text send before ever calling this — reaching here is a bug.
    throw new Error(`BridgedAdapter(${this.platform}): inline buttons not supported`)
  }

  async sendTyping(_channelId: string, _opts?: SendOptions): Promise<void> {
    // No typing indicator over the bridge this stage — stay silent.
  }

  async sendFile(
    channelId: string,
    file: Buffer,
    filename: string,
    caption?: string,
    _opts?: SendOptions,
  ): Promise<SentMessage> {
    // POO-665 U4: a host WITHOUT the delegate still throws (reaching here is
    // a bug — the capability gate should have refused); WITH one, the send
    // delegates and rides the same SentMessage shape as sendText.
    if (!this.deliverFile) {
      throw new Error(`BridgedAdapter(${this.platform}): file send not supported`)
    }
    const result = await this.deliverFile(channelId, file, filename, caption)
    return {
      platform: this.platform,
      channelId,
      messageId: result.messageId,
    }
  }
}
